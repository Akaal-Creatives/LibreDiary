/**
 * useEncryption — E2EE key lifecycle management composable
 *
 * Manages the client-side encryption key hierarchy:
 * - Passphrase → Master Key (Argon2id)
 * - Master Key wraps X25519 private key and workspace keys
 * - Content encryption/decryption with workspace keys
 *
 * Keys are held in memory only — never persisted to disk.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { ref } from 'vue';
import { encryptionService } from '../services/encryption.service';
import { wipeLocalData } from '../services/local-wipe';
import { ApiError } from '../services/api';

/**
 * Lazy-load the crypto module on first use.
 * The module contains libsodium (~1.2 MB) and should only be
 * fetched when E2EE is actually needed.
 */
import type * as CryptoModuleType from '@librediary/shared/crypto';

let cryptoModulePromise: Promise<typeof CryptoModuleType> | null = null;

function loadCrypto() {
  if (!cryptoModulePromise) {
    cryptoModulePromise = import('@librediary/shared/crypto');
  }
  return cryptoModulePromise;
}

// =============================================
// Helpers
// =============================================

function toBase64(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data));
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Text sealed to the user's own public key; all fields base64 */
export interface SealedText {
  ciphertext: string;
  nonce: string;
  senderPublicKey: string;
}

const PUBLIC_KEY_STORAGE_KEY = 'librediary:e2ee-public-key';

/** The device copy of a user's public key, or null for another user or bad data. */
function cachedPublicKey(userId: string): string | null {
  const raw = localStorage.getItem(PUBLIC_KEY_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'userId' in parsed &&
      'publicKey' in parsed &&
      parsed.userId === userId &&
      typeof parsed.publicKey === 'string'
    ) {
      return parsed.publicKey;
    }
  } catch {
    // Corrupt entry: treated as absent and replaced on the next online read
  }
  return null;
}

/** Base64 SHA-256 of a recovery key, the form the server stores */
async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toBase64(new Uint8Array(digest));
}

// =============================================
// State (module-level singleton)
// =============================================

const masterKey = ref<Uint8Array | null>(null);
const privateKey = ref<Uint8Array | null>(null);
const isUnlocked = ref(false);
const isSetUp = ref(false);

// Cache for decrypted workspace keys: orgId → key
const workspaceKeys = new Map<string, Uint8Array>();

const clearListeners = new Set<() => void>();

/** Run `listener` each time the keys leave memory: what they opened must go too. */
export function onKeysCleared(listener: () => void): void {
  clearListeners.add(listener);
}

// =============================================
// Composable
// =============================================

export function useEncryption() {
  /**
   * Check E2EE setup status from server.
   */
  async function checkStatus(): Promise<void> {
    const status = await encryptionService.getStatus();
    isSetUp.value = status.isSetUp;
  }

  /**
   * Initial E2EE setup: derive master key, generate keypair, create recovery key.
   * Returns the recovery key string for the user to save.
   */
  async function setupEncryption(passphrase: string) {
    const e2ee = await loadCrypto();

    // 1. Derive master key from passphrase
    const { key: mk, salt } = await e2ee.deriveKeyFromPassphrase(passphrase);

    // 2. Generate X25519 keypair for key sharing
    const keyPair = await e2ee.generateKeyPair();

    // 3. Wrap private key with master key for server storage
    const wrappedPrivateKey = await e2ee.wrapKey(keyPair.privateKey, mk);

    // 4. Generate recovery key
    const recovery = await e2ee.generateRecoveryKey(mk);

    // 5. Send to server
    await encryptionService.setup({
      publicKey: toBase64(keyPair.publicKey),
      encryptedPrivateKey: toBase64(wrappedPrivateKey),
      keySalt: toBase64(salt),
      keyParams: { memoryLimit: 65536, opsLimit: 3 },
      recoveryEncryptedMasterKey: {
        version: recovery.encryptedMasterKey.version,
        iv: toBase64(recovery.encryptedMasterKey.iv),
        ciphertext: toBase64(recovery.encryptedMasterKey.ciphertext),
      },
      recoverySalt: toBase64(recovery.salt),
      recoveryKeyHash: await sha256Base64(recovery.recoveryKey),
    });

    // 6. Store keys in memory
    masterKey.value = mk;
    privateKey.value = keyPair.privateKey;
    isUnlocked.value = true;
    isSetUp.value = true;

    return { recoveryKey: recovery.recoveryKey };
  }

  /**
   * Unlock E2EE by deriving master key from passphrase.
   */
  async function unlock(passphrase: string): Promise<void> {
    const e2ee = await loadCrypto();

    // 1. Get encryption data from server (salt, encrypted private key, etc.)
    const data = await encryptionService.getData();

    // 2. Re-derive master key
    const salt = fromBase64(data.keySalt);
    const mk = await e2ee.deriveKeyFromPassphraseWithSalt(passphrase, salt);

    // 3. Unwrap private key
    const encryptedPk = fromBase64(data.encryptedPrivateKey);
    const pk = await e2ee.unwrapKey(encryptedPk, mk);

    // 4. Store in memory
    masterKey.value = mk;
    privateKey.value = pk;
    isUnlocked.value = true;
    isSetUp.value = true;
  }

  /** Zero and drop every key held in memory. Synchronous. */
  function clearKeys(): void {
    // Zero out key data before releasing
    if (masterKey.value) masterKey.value.fill(0);
    if (privateKey.value) privateKey.value.fill(0);
    workspaceKeys.forEach((key) => key.fill(0));

    masterKey.value = null;
    privateKey.value = null;
    isUnlocked.value = false;
    workspaceKeys.clear();
    clearListeners.forEach((listener) => listener());
  }

  /**
   * Lock E2EE — clear all keys from memory, then wipe local offline data.
   * The keys are cleared synchronously, before the first await.
   * @throws AggregateError when part of the local data could not be wiped
   */
  async function lock(): Promise<void> {
    clearKeys();
    await wipeLocalData();
  }

  /**
   * Encrypt string content with a workspace key.
   * Returns base64-encoded encrypted buffer.
   */
  async function encryptContent(content: string, key: Uint8Array): Promise<string> {
    const e2ee = await loadCrypto();
    const plaintext = new TextEncoder().encode(content);
    const encrypted = await e2ee.encrypt(plaintext, key);
    const buffer = e2ee.serialise(encrypted);
    return toBase64(buffer);
  }

  /**
   * Decrypt base64-encoded content with a workspace key.
   * Returns the original string.
   */
  async function decryptContent(encryptedBase64: string, key: Uint8Array): Promise<string> {
    const e2ee = await loadCrypto();
    const buffer = fromBase64(encryptedBase64);
    const envelope = e2ee.deserialise(buffer);
    const plaintext = await e2ee.decrypt(envelope, key);
    return new TextDecoder().decode(plaintext);
  }

  /**
   * Encrypt binary data with a workspace key.
   * Returns the serialised encrypted envelope as Uint8Array.
   */
  async function encryptBinary(data: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
    const e2ee = await loadCrypto();
    const encrypted = await e2ee.encrypt(data, key);
    return e2ee.serialise(encrypted);
  }

  /**
   * Decrypt binary data that was encrypted with encryptBinary.
   * Returns the original Uint8Array.
   */
  async function decryptBinary(data: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
    const e2ee = await loadCrypto();
    const envelope = e2ee.deserialise(data);
    return e2ee.decrypt(envelope, key);
  }

  /** Encrypt a file for upload, under a key of its own (see file-envelope.ts). */
  async function sealFile(data: Uint8Array, key: Uint8Array, orgId: string): Promise<Uint8Array> {
    const e2ee = await loadCrypto();
    return e2ee.sealFile(data, key, orgId);
  }

  /**
   * Open a file sealed by sealFile.
   * @throws when the key or the workspace is another one, or the bytes are damaged
   */
  async function openFile(data: Uint8Array, key: Uint8Array, orgId: string): Promise<Uint8Array> {
    const e2ee = await loadCrypto();
    return e2ee.openFile(data, key, orgId);
  }

  /**
   * Get or fetch a decrypted workspace key for an organisation.
   */
  async function getWorkspaceKey(orgId: string): Promise<Uint8Array | null> {
    // Return cached key if available
    if (workspaceKeys.has(orgId)) {
      return workspaceKeys.get(orgId)!;
    }

    if (!privateKey.value) return null;

    try {
      const keyShare = await encryptionService.getWorkspaceKeyShare(orgId);
      const senderPublicKey = fromBase64(keyShare.sharedByPublicKey);
      const nonce = fromBase64(keyShare.nonce);
      const encryptedKey = fromBase64(keyShare.encryptedKey);

      // Reconstruct the EncryptedKeyShare format
      const e2ee = await loadCrypto();
      const workspaceKey = e2ee.decryptFromSender(
        { nonce, encryptedKey },
        privateKey.value,
        senderPublicKey
      );

      workspaceKeys.set(orgId, workspaceKey);
      return workspaceKey;
    } catch {
      return null;
    }
  }

  /**
   * The user's own public key: from the server when it answers, else the copy
   * kept on this device. Null when neither exists. A public key is not secret,
   * so it stays on the device across a lock.
   */
  async function ownPublicKey(userId: string): Promise<string | null> {
    try {
      const status = await encryptionService.getStatus();
      if (status.isSetUp && status.publicKey) {
        localStorage.setItem(
          PUBLIC_KEY_STORAGE_KEY,
          JSON.stringify({ userId, publicKey: status.publicKey })
        );
        return status.publicKey;
      }
    } catch (error) {
      // Offline or no answer: the device copy below is the fallback
      if (!(error instanceof ApiError)) throw error;
    }
    return cachedPublicKey(userId);
  }

  /** Keep a device copy of the public key while online, for sealing offline later. */
  async function prefetchOwnPublicKey(userId: string): Promise<void> {
    await ownPublicKey(userId);
  }

  /**
   * Seal text so only this user's private key can open it. Needs no unlock:
   * an ephemeral key pair encrypts to the user's public key (a sealed box).
   * @throws when no public key is known for the user
   */
  async function sealForSelf(text: string, userId: string): Promise<SealedText> {
    const publicKey = await ownPublicKey(userId);
    if (!publicKey) throw new Error('No public key to protect the text with');
    const e2ee = await loadCrypto();
    const ephemeral = await e2ee.generateKeyPair();
    try {
      const sealed = await e2ee.encryptForRecipient(
        new TextEncoder().encode(text),
        ephemeral.privateKey,
        fromBase64(publicKey)
      );
      return {
        ciphertext: toBase64(sealed.encryptedKey),
        nonce: toBase64(sealed.nonce),
        senderPublicKey: toBase64(ephemeral.publicKey),
      };
    } finally {
      ephemeral.privateKey.fill(0);
    }
  }

  /**
   * Open text sealed by sealForSelf.
   * @throws when locked, or when the text was sealed to another key
   */
  async function openSealed(sealed: SealedText): Promise<string> {
    if (!privateKey.value) throw new Error('Encryption is locked');
    const e2ee = await loadCrypto();
    const plaintext = e2ee.decryptFromSender(
      { encryptedKey: fromBase64(sealed.ciphertext), nonce: fromBase64(sealed.nonce) },
      privateKey.value,
      fromBase64(sealed.senderPublicKey)
    );
    return new TextDecoder().decode(plaintext);
  }

  /**
   * Recover access using a recovery key and set a new passphrase.
   * Returns the new recovery key for the user to save.
   */
  async function recoverWithRecoveryKey(
    recoveryKey: string,
    newPassphrase: string
  ): Promise<{ recoveryKey: string }> {
    // 1. Get existing encryption data (includes recovery-encrypted master key)
    const data = await encryptionService.getData();

    // 2. Reconstruct encrypted master key from server data
    const recoveryEncMk = data.recoveryEncryptedMasterKey!;
    const encryptedMasterKey = {
      version: recoveryEncMk.version as number,
      iv: fromBase64(recoveryEncMk.iv as string),
      ciphertext: fromBase64(recoveryEncMk.ciphertext as string),
    };
    const recoverySalt = fromBase64(data.recoverySalt as string);

    // 3. Recover master key using recovery key (validates the key; throws if wrong)
    const e2ee = await loadCrypto();
    const recoveredMk = await e2ee.recoverMasterKey(recoveryKey, encryptedMasterKey, recoverySalt);

    // 4. Open the EXISTING private key. Keeping the key pair keeps every
    //    workspace key share (sealed to the public key) readable.
    let existingPrivateKey: Uint8Array;
    try {
      existingPrivateKey = await e2ee.unwrapKey(fromBase64(data.encryptedPrivateKey), recoveredMk);
    } finally {
      recoveredMk.fill(0);
    }

    // 5. Derive new key from new passphrase
    const { key: newKey, salt: newSalt } = await e2ee.deriveKeyFromPassphrase(newPassphrase);

    // 6. Rewrap the same private key with the new master key
    const wrappedPrivateKey = await e2ee.wrapKey(existingPrivateKey, newKey);

    // 7. Generate new recovery key
    const recovery = await e2ee.generateRecoveryKey(newKey);

    // 8. Update server; the old recovery key hash proves the user holds it
    await encryptionService.recover({
      currentRecoveryKeyHash: await sha256Base64(recoveryKey),
      encryptedPrivateKey: toBase64(wrappedPrivateKey),
      keySalt: toBase64(newSalt),
      keyParams: { memoryLimit: 65536, opsLimit: 3 },
      recoveryEncryptedMasterKey: {
        version: recovery.encryptedMasterKey.version,
        iv: toBase64(recovery.encryptedMasterKey.iv),
        ciphertext: toBase64(recovery.encryptedMasterKey.ciphertext),
      },
      recoverySalt: toBase64(recovery.salt),
      recoveryKeyHash: await sha256Base64(recovery.recoveryKey),
    });

    // 9. Store keys in memory
    masterKey.value = newKey;
    privateKey.value = existingPrivateKey;
    isUnlocked.value = true;
    isSetUp.value = true;

    return { recoveryKey: recovery.recoveryKey };
  }

  return {
    // State
    masterKey,
    privateKey,
    isUnlocked,
    isSetUp,

    // Actions
    checkStatus,
    setupEncryption,
    unlock,
    lock,
    clearKeys,
    encryptContent,
    decryptContent,
    encryptBinary,
    decryptBinary,
    sealFile,
    openFile,
    getWorkspaceKey,
    recoverWithRecoveryKey,
    prefetchOwnPublicKey,
    sealForSelf,
    openSealed,
  };
}
