/**
 * useEncryption — E2EE key lifecycle management composable
 *
 * Manages the client-side encryption key hierarchy:
 * - Passphrase → Master Key (Argon2id)
 * - Master Key wraps the X25519 private key and the hybrid (X-Wing) private key
 * - A key share, sealed to one of these two keys, holds the workspace key
 * - Content encryption/decryption with workspace keys
 *
 * Keys are held in memory only — never persisted to disk.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { ref } from 'vue';
import { KEY_SHARE_VERSION } from '@librediary/shared/utils';
import {
  encryptionService,
  type EncryptionData,
  type RecoverKeysInput,
} from '../services/encryption.service';
import { newHybridKeyPair, openStoredShare } from '../services/key-shares';
import { wipeLocalData } from '../services/local-wipe';
import { announceKeyClear } from '../services/key-lifecycle';
import { openPageWork } from '../services/open-page-work';
import { ApiError, isApiError } from '../services/api';
import type { Sealed, WorkspaceKey } from '../services/workspace-key';
import { fromBase64, sameBytes, toBase64 } from '../utils/bytes';
import { keyHolder } from './keyHolder';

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

/** The part of a new recovery key that the server stores. The key itself is not in it. */
async function recoveryFields(recovery: CryptoModuleType.RecoveryKeyData) {
  const { version, iv, ciphertext } = recovery.encryptedMasterKey;
  return {
    recoveryEncryptedMasterKey: { version, iv: toBase64(iv), ciphertext: toBase64(ciphertext) },
    recoverySalt: toBase64(recovery.salt),
    recoveryKeyHash: await sha256Base64(recovery.recoveryKey),
  };
}

// =============================================
// State (module-level singleton)
// =============================================

const masterKey = ref<Uint8Array | null>(null);
const privateKey = ref<Uint8Array | null>(null);
/** The seed of the hybrid key. Null while the user has none, or it did not open */
const pqPrivateKey = ref<Uint8Array | null>(null);
/** The salt that names the master key in memory */
let keySalt: string | null = null;
/** Counts the times that the keys left memory */
let clearCount = 0;
const isUnlocked = ref(false);
const isSetUp = ref(false);

/**
 * How long a workspace key is used before the server is asked again. After a change of the key
 * this is no safety rule: the server refuses what has the number of an old key, and the key is
 * read again then. One case still needs it. A workspace that is encrypted again after the purge,
 * 7 days after encryption was turned off (GRACE_PERIOD_MS in apps/server), gets a new key with
 * the same number. So this must stay shorter than those 7 days.
 */
const KEY_RECHECK_MS = 24 * 60 * 60 * 1000;

// Cache for the present workspace keys, by workspace. `readAt`: when the server had this key
const workspaceKeys = new Map<string, WorkspaceKey & { readAt: number }>();

/** Older keys, by workspace and number. They only open what they sealed. */
const retiredKeys = new Map<string, WorkspaceKey>();
/** Reads of older shares that run now: a page with many old images needs one request. */
const retiredReads = new Map<string, Promise<WorkspaceKeyResult>>();

const retiredId = (orgId: string, keyEpoch: number) => `${orgId}/${keyEpoch}`;

/** The keys left memory while something worked with them. */
export class KeysClearedError extends Error {
  constructor() {
    super('The encryption keys were cleared');
    this.name = 'KeysClearedError';
  }
}

/** Zero and drop the present key of a workspace: the next use reads the share from the server. */
export function dropWorkspaceKey(orgId: string): void {
  workspaceKeys.get(orgId)?.key.fill(0);
  workspaceKeys.delete(orgId);
}

function holdRetiredKey(orgId: string, retired: WorkspaceKey): WorkspaceKey {
  const id = retiredId(orgId, retired.keyEpoch);
  const held = retiredKeys.get(id);
  if (held) {
    // Others may use that array
    if (held.key !== retired.key) retired.key.fill(0);
    return held;
  }
  retiredKeys.set(id, retired);
  return retired;
}

/** Keep a key that the server's share just gave. Returns the one to use. */
function holdWorkspaceKey(orgId: string, next: WorkspaceKey): WorkspaceKey {
  const held = workspaceKeys.get(orgId);
  if (held && held.keyEpoch === next.keyEpoch && sameBytes(held.key, next.key)) {
    // Others may use that array
    next.key.fill(0);
    workspaceKeys.set(orgId, { ...held, readAt: Date.now() });
    return held;
  }
  if (held && held.keyEpoch !== next.keyEpoch) {
    // Not zeroed: what it seals now has the old number, and the server refuses that
    workspaceKeys.delete(orgId);
    holdRetiredKey(orgId, { key: held.key, keyEpoch: held.keyEpoch });
  } else {
    dropWorkspaceKey(orgId);
  }
  workspaceKeys.set(orgId, { ...next, readAt: Date.now() });
  return next;
}

/**
 * Call it after a key was used to seal something, before the result leaves. A key is zeroed in
 * place, at any moment: what was sealed with zeroes, everybody could open.
 * @throws KeysClearedError
 */
export function assertNotZeroed(key: Uint8Array): void {
  if (key.every((byte) => byte === 0)) throw new KeysClearedError();
}

/** Copies of the keys, for work that waits: a lock zeroes the originals at any moment. */
export interface BorrowedKeys {
  userId: string;
  masterKey: Uint8Array | null;
  keySalt: string | null;
  privateKey: Uint8Array;
  pqPrivateKey: Uint8Array | null;
  /**
   * Call it after each wait, before a result is kept or sent.
   * @throws KeysClearedError after a lock, a sign-out or a change of user
   */
  check(): void;
}

/** Why there is a workspace key or not. Only `noShare` means that the user has no access. */
export type WorkspaceKeyResult =
  ({ kind: 'key' } & WorkspaceKey) | { kind: 'locked' | 'noShare' | 'notOpened' | 'unread' };

const keyResult = ({ key, keyEpoch }: WorkspaceKey): WorkspaceKeyResult => ({
  kind: 'key',
  key,
  keyEpoch,
});

function holdKeys(next: {
  masterKey: Uint8Array;
  keySalt: string;
  privateKey: Uint8Array;
  pqPrivateKey: Uint8Array | null;
}): void {
  masterKey.value = next.masterKey;
  keySalt = next.keySalt;
  privateKey.value = next.privateKey;
  pqPrivateKey.value = next.pqPrivateKey;
  isUnlocked.value = true;
  isSetUp.value = true;
}

/**
 * Run work with copies of the keys, and zero the copies after it.
 * @throws KeysClearedError when the tab is locked
 */
export async function withKeys<T>(work: (keys: BorrowedKeys) => Promise<T>): Promise<T> {
  if (!privateKey.value) throw new KeysClearedError();
  const userId = keyHolder();
  if (!userId) throw new Error('Encryption keys without a signed-in user');
  const started = clearCount;
  const keys: BorrowedKeys = {
    userId,
    masterKey: masterKey.value?.slice() ?? null,
    keySalt,
    privateKey: privateKey.value.slice(),
    pqPrivateKey: pqPrivateKey.value?.slice() ?? null,
    check() {
      if (clearCount !== started || keyHolder() !== userId) throw new KeysClearedError();
    },
  };
  try {
    return await work(keys);
  } finally {
    keys.masterKey?.fill(0);
    keys.privateKey.fill(0);
    keys.pqPrivateKey?.fill(0);
  }
}

/**
 * Take the hybrid private key from the copy on the server, and keep it in memory. Another
 * tab or device may have added the key after this tab was unlocked.
 * @returns the hybrid public key, or null when the user has no hybrid key
 * @throws when it does not open with the master key in memory
 */
export async function loadHybridKey(keys: BorrowedKeys): Promise<string | null> {
  const data = await encryptionService.getData();
  keys.check();
  if (!data.pqPublicKey || !data.encryptedPqPrivateKey) return null;
  if (!keys.masterKey) throw new Error('The hybrid key needs the master key');
  const e2ee = await loadCrypto();
  const seed = await e2ee.unwrapKey(fromBase64(data.encryptedPqPrivateKey), keys.masterKey);
  keys.pqPrivateKey?.fill(0);
  keys.pqPrivateKey = seed;
  keys.check();
  pqPrivateKey.value = seed.slice();
  return data.pqPublicKey;
}

/** The hybrid private key, or null. A damaged one must not stop an unlock. */
async function unwrapHybridKey(
  data: EncryptionData,
  master: Uint8Array
): Promise<Uint8Array | null> {
  if (!data.encryptedPqPrivateKey) return null;
  const e2ee = await loadCrypto();
  try {
    return await e2ee.unwrapKey(fromBase64(data.encryptedPqPrivateKey), master);
  } catch (error) {
    console.error('The hybrid private key does not open:', error);
    return null;
  }
}

/**
 * Send a recovery, with the hybrid private key wrapped again when the user has one.
 * @returns the hybrid private key, or null
 */
async function sendRecovery(
  input: RecoverKeysInput,
  data: EncryptionData,
  oldMasterKey: Uint8Array,
  newMasterKey: Uint8Array
): Promise<Uint8Array | null> {
  if (!data.encryptedPqPrivateKey) {
    await encryptionService.recover(input);
    return null;
  }
  const e2ee = await loadCrypto();
  // Not unwrapHybridKey(): the server takes no recovery without this key
  const seed = await e2ee.unwrapKey(fromBase64(data.encryptedPqPrivateKey), oldMasterKey);
  const encryptedPqPrivateKey = toBase64(await e2ee.wrapKey(seed, newMasterKey));
  await encryptionService.recover({ ...input, encryptedPqPrivateKey });
  return seed;
}

function whyNoKey(error: unknown): Exclude<WorkspaceKeyResult, { kind: 'key' }> {
  if (error instanceof KeysClearedError) return { kind: 'locked' };
  if (error instanceof ApiError) {
    return { kind: error.code === 'KEY_SHARE_NOT_FOUND' ? 'noShare' : 'unread' };
  }
  console.error('Failed to open the workspace key:', error);
  return { kind: 'notOpened' };
}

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
   * Initial E2EE setup: derive master key, generate both key pairs, create recovery key.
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

    const hybrid = await newHybridKeyPair(mk);

    // 4. Generate recovery key
    const recovery = await e2ee.generateRecoveryKey(mk);

    // 5. Send to server
    await encryptionService.setup({
      publicKey: toBase64(keyPair.publicKey),
      encryptedPrivateKey: toBase64(wrappedPrivateKey),
      pqPublicKey: toBase64(hybrid.publicKey),
      encryptedPqPrivateKey: toBase64(hybrid.wrappedPrivateKey),
      keySalt: toBase64(salt),
      keyParams: { memoryLimit: 65536, opsLimit: 3 },
      ...(await recoveryFields(recovery)),
    });

    // 6. Store keys in memory
    holdKeys({
      masterKey: mk,
      keySalt: toBase64(salt),
      privateKey: keyPair.privateKey,
      pqPrivateKey: hybrid.privateKey,
    });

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

    // 3. Unwrap the private keys
    const encryptedPk = fromBase64(data.encryptedPrivateKey);
    const pk = await e2ee.unwrapKey(encryptedPk, mk);
    const pqPk = await unwrapHybridKey(data, mk);

    // 4. Store in memory
    holdKeys({ masterKey: mk, keySalt: data.keySalt, privateKey: pk, pqPrivateKey: pqPk });
  }

  /** Zero and drop every key held in memory. Synchronous. */
  function clearKeys(): void {
    announceKeyClear();
    // Zero out key data before releasing
    if (masterKey.value) masterKey.value.fill(0);
    if (privateKey.value) privateKey.value.fill(0);
    if (pqPrivateKey.value) pqPrivateKey.value.fill(0);
    workspaceKeys.forEach(({ key }) => key.fill(0));
    retiredKeys.forEach(({ key }) => key.fill(0));

    clearCount++;
    masterKey.value = null;
    privateKey.value = null;
    pqPrivateKey.value = null;
    keySalt = null;
    isUnlocked.value = false;
    workspaceKeys.clear();
    retiredKeys.clear();
    retiredReads.clear();
    clearListeners.forEach((listener) => listener());
  }

  /**
   * Lock E2EE — clear all keys from memory, then wipe local offline data. An open encrypted
   * page first gets a short time to send its last edits. Without one, the keys are cleared
   * synchronously, before the first await.
   * @throws AggregateError when part of the local data could not be wiped
   */
  async function lock(): Promise<void> {
    if (openPageWork.any()) await openPageWork.finish();
    clearKeys();
    await wipeLocalData();
  }

  /**
   * Encrypt string content with a workspace key.
   * Returns the base64-encoded encrypted buffer, with the number of the key.
   */
  async function encryptContent(
    content: string,
    { key, keyEpoch }: WorkspaceKey
  ): Promise<Sealed<string>> {
    const e2ee = await loadCrypto();
    const plaintext = new TextEncoder().encode(content);
    const encrypted = await e2ee.encrypt(plaintext, key);
    assertNotZeroed(key);
    const buffer = e2ee.serialise(encrypted);
    return { sealed: toBase64(buffer), keyEpoch };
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
   * Returns the serialised encrypted envelope, with the number of the key.
   */
  async function encryptBinary(
    data: Uint8Array,
    { key, keyEpoch }: WorkspaceKey
  ): Promise<Sealed<Uint8Array>> {
    const e2ee = await loadCrypto();
    assertNotZeroed(key);
    const encrypted = await e2ee.encrypt(data, key);
    assertNotZeroed(key);
    return { sealed: e2ee.serialise(encrypted), keyEpoch };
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
  async function sealFile(
    data: Uint8Array,
    { key, keyEpoch }: WorkspaceKey,
    orgId: string
  ): Promise<Sealed<Uint8Array>> {
    const e2ee = await loadCrypto();
    const sealed = await e2ee.sealFile(data, key, orgId);
    assertNotZeroed(key);
    return { sealed, keyEpoch };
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
   * Open the share that the server has now, or the one of an older key, and keep its key. The
   * number comes from the share, never from who asked.
   */
  async function fetchWorkspaceKey(
    orgId: string,
    olderEpoch?: number
  ): Promise<WorkspaceKeyResult> {
    try {
      return await withKeys(async (keys) => {
        const share = await encryptionService.getWorkspaceKeyShare(orgId, olderEpoch);
        keys.check();
        const { keyEpoch } = share;
        if (olderEpoch !== undefined && keyEpoch !== olderEpoch) {
          throw new Error(`Asked for the share of key ${olderEpoch}, and got that of ${keyEpoch}`);
        }
        if (share.version === KEY_SHARE_VERSION.HYBRID && !keys.pqPrivateKey) {
          try {
            await loadHybridKey(keys);
          } catch (error) {
            // The replaced share needs no hybrid key
            if (!share.previousShare) throw error;
          }
        }
        const context = { organizationId: orgId, userId: keys.userId };
        const { key } = await openStoredShare(share, keys, context);
        try {
          keys.check();
        } catch (error) {
          key.fill(0);
          throw error;
        }
        const hold = olderEpoch === undefined ? holdWorkspaceKey : holdRetiredKey;
        return keyResult(hold(orgId, { key, keyEpoch }));
      });
    } catch (error) {
      return whyNoKey(error);
    }
  }

  /**
   * The key of a workspace, or why there is none. A key in memory is used for a day, and
   * longer while the server gives no answer.
   * @param fresh ask the server in any case, and use nothing else
   */
  async function readWorkspaceKey(
    orgId: string,
    { fresh = false } = {}
  ): Promise<WorkspaceKeyResult> {
    const held = workspaceKeys.get(orgId);
    const isRecent = held && Math.abs(Date.now() - held.readAt) < KEY_RECHECK_MS;
    if (isRecent && !fresh) return keyResult(held);

    const result = await fetchWorkspaceKey(orgId);
    if (result.kind === 'unread' && !fresh) {
      const still = workspaceKeys.get(orgId);
      return still ? keyResult(still) : result;
    }
    // The user has no share, or not one of the key in memory
    if (result.kind === 'noShare' || result.kind === 'notOpened') dropWorkspaceKey(orgId);
    return result;
  }

  /** The key of a workspace, or null. readWorkspaceKey() says why there is none. */
  async function getWorkspaceKey(orgId: string): Promise<WorkspaceKey | null> {
    const result = await readWorkspaceKey(orgId);
    return result.kind === 'key' ? { key: result.key, keyEpoch: result.keyEpoch } : null;
  }

  /**
   * The key that has this number, to open what it sealed. An older key comes from the share
   * that the server kept. A number above the one in memory says that the workspace has a new
   * key, so the share is read again. No other key is ever tried in its place.
   */
  async function readWorkspaceKeyOf(orgId: string, keyEpoch: number): Promise<WorkspaceKeyResult> {
    let present = await readWorkspaceKey(orgId);
    if (present.kind === 'key' && present.keyEpoch < keyEpoch) {
      present = await readWorkspaceKey(orgId, { fresh: true });
      // The server names a key that it gives to nobody yet, or not to this member
      if (present.kind === 'key' && present.keyEpoch < keyEpoch) return { kind: 'noShare' };
    }
    if (present.kind === 'key' && present.keyEpoch === keyEpoch) return present;
    // A member who waits for the new key can still read what older keys sealed
    return present.kind === 'key' || present.kind === 'noShare'
      ? readRetiredKey(orgId, keyEpoch)
      : present;
  }

  /** An older key: from memory, or one request for its share at a time. */
  async function readRetiredKey(orgId: string, keyEpoch: number): Promise<WorkspaceKeyResult> {
    const id = retiredId(orgId, keyEpoch);
    const held = retiredKeys.get(id);
    if (held) return keyResult(held);
    const running = retiredReads.get(id);
    if (running) return running;
    const read = fetchWorkspaceKey(orgId, keyEpoch).finally(() => {
      if (retiredReads.get(id) === read) retiredReads.delete(id);
    });
    retiredReads.set(id, read);
    return read;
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

    try {
      // 4. Open the EXISTING private keys. Keeping the key pairs keeps every
      //    workspace key share (sealed to a public key) readable.
      const existingPrivateKey = await e2ee.unwrapKey(
        fromBase64(data.encryptedPrivateKey),
        recoveredMk
      );

      // 5. Derive new key from new passphrase
      const { key: newKey, salt: newSalt } = await e2ee.deriveKeyFromPassphrase(newPassphrase);

      // 6. Rewrap the same private key with the new master key
      const wrappedPrivateKey = await e2ee.wrapKey(existingPrivateKey, newKey);

      // 7. Generate new recovery key
      const recovery = await e2ee.generateRecoveryKey(newKey);

      // 8. Update server; the old recovery key hash proves the user holds it
      const input = {
        currentRecoveryKeyHash: await sha256Base64(recoveryKey),
        encryptedPrivateKey: toBase64(wrappedPrivateKey),
        keySalt: toBase64(newSalt),
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        ...(await recoveryFields(recovery)),
      };
      const recoverWith = (keys: EncryptionData) => sendRecovery(input, keys, recoveredMk, newKey);
      const existingPqKey = await recoverWith(data).catch(async (error: unknown) => {
        // Another tab added the hybrid key since the read. Once only: the server limits the tries
        if (!isApiError(error, 'HYBRID_KEY_REQUIRED')) throw error;
        return recoverWith(await encryptionService.getData());
      });

      // 9. Store keys in memory
      holdKeys({
        masterKey: newKey,
        keySalt: toBase64(newSalt),
        privateKey: existingPrivateKey,
        pqPrivateKey: existingPqKey,
      });
      return { recoveryKey: recovery.recoveryKey };
    } finally {
      recoveredMk.fill(0);
    }
  }

  return {
    // State
    masterKey,
    privateKey,
    pqPrivateKey,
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
    readWorkspaceKey,
    getWorkspaceKey,
    readWorkspaceKeyOf,
    recoverWithRecoveryKey,
    prefetchOwnPublicKey,
    sealForSelf,
    openSealed,
  };
}
