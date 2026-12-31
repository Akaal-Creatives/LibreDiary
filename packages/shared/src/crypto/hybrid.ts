/**
 * Hybrid Key Shares — X-Wing (X25519 with ML-KEM-768), HKDF-SHA-256, AES-256-GCM
 *
 * Version 2 of the workspace key share. X-Wing gives a fresh shared secret for the
 * recipient's public key, HKDF makes an AES key from it, and AES-GCM seals the workspace
 * key. HKDF and the tag both bind the workspace, the recipient and the recipient's public
 * key, so a share does not open anywhere else.
 *
 * A share does not prove who made it, as in version 1: the server tells the client which
 * share to open.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import sodium from 'libsodium-wrappers-sumo';
import { HYBRID_KEY_BYTES, KEY_SHARE_VERSION, isBase64OfSize } from '../utils/key-share-format.js';
import { decryptFromSender } from './asymmetric.js';
import { copyWorkspaceKey } from './file-envelope.js';
import { CRYPTO_CONSTANTS } from './types.js';
import type {
  HybridKeyShare,
  KeyPair,
  KeyShareContext,
  KeyShareKeys,
  StoredKeyShare,
} from './types.js';

const KEY_INFO = new TextEncoder().encode('librediary-wks-v2');

function toBuffer(data: Uint8Array): ArrayBuffer {
  return new Uint8Array(data).buffer as ArrayBuffer;
}

function toBase64(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data));
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

function assertSize(data: Uint8Array, bytes: number, name: string): void {
  if (data.length !== bytes) throw new Error(`The ${name} must be ${bytes} bytes`);
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', toBuffer(data)));
}

/** The length first, so that two pairs of ids never give the same bytes. */
function withLength(text: string): Uint8Array {
  if (!text) throw new Error('The key share context needs a workspace id and a user id');
  const encoded = new TextEncoder().encode(text);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, encoded.length);
  return concat(length, encoded);
}

function contextBytes(context: KeyShareContext, recipientKeyHash: Uint8Array): Uint8Array {
  return concat(withLength(context.organizationId), withLength(context.userId), recipientKeyHash);
}

async function sealingKey(
  sharedSecret: Uint8Array,
  context: Uint8Array,
  usage: 'encrypt' | 'decrypt'
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', toBuffer(sharedSecret), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      // Each shared secret is random and used once: RFC 5869 needs no salt for it
      salt: new ArrayBuffer(0),
      info: toBuffer(concat(KEY_INFO, context)),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
}

/** Generate an X-Wing key pair. The private key is the 32-byte seed. */
export async function generateHybridKeyPair(): Promise<KeyPair> {
  await sodium.ready;
  const { publicKey, privateKey } = sodium.crypto_kem_xwing_keypair();
  assertSize(publicKey, HYBRID_KEY_BYTES.PUBLIC_KEY, 'hybrid public key');
  assertSize(privateKey, HYBRID_KEY_BYTES.PRIVATE_KEY, 'hybrid private key');
  return { publicKey, privateKey };
}

/**
 * Wrap a workspace key for one member.
 *
 * @param workspaceKey - The key to share
 * @param recipientPqPublicKey - The hybrid public key that the server has for the member
 * @param context - The workspace, and the member who gets the share
 * @returns The fields that the server takes for a version 2 share
 * @throws If a key has another size, was cleared, or is not a valid public key
 */
export async function wrapKeyForRecipient(
  workspaceKey: Uint8Array,
  recipientPqPublicKey: Uint8Array,
  context: KeyShareContext
): Promise<HybridKeyShare> {
  const rawKey = new Uint8Array(copyWorkspaceKey(workspaceKey));
  let sharedSecret: Uint8Array | undefined;
  try {
    assertSize(recipientPqPublicKey, HYBRID_KEY_BYTES.PUBLIC_KEY, 'hybrid public key');
    await sodium.ready;
    const recipientKeyHash = await sha256(recipientPqPublicKey);
    const bound = contextBytes(context, recipientKeyHash);
    const kem = sodium.crypto_kem_xwing_enc(recipientPqPublicKey);
    sharedSecret = kem.sharedSecret;

    const iv = crypto.getRandomValues(new Uint8Array(CRYPTO_CONSTANTS.IV_LENGTH));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: toBuffer(bound) },
      await sealingKey(sharedSecret, bound, 'encrypt'),
      rawKey
    );
    return {
      version: KEY_SHARE_VERSION.HYBRID,
      encryptedKey: toBase64(concat(iv, new Uint8Array(sealed))),
      kemCiphertext: toBase64(kem.ciphertext),
      recipientKeyHash: toBase64(recipientKeyHash),
    };
  } finally {
    rawKey.fill(0);
    sharedSecret?.fill(0);
  }
}

/**
 * Open a version 2 share.
 * @throws when the share is damaged, or was made for another workspace, member or key
 */
export async function unwrapKeyFromShare(
  share: Pick<HybridKeyShare, 'encryptedKey' | 'kemCiphertext'>,
  pqPrivateKey: Uint8Array,
  context: KeyShareContext
): Promise<Uint8Array> {
  if (
    !isBase64OfSize(share.encryptedKey, HYBRID_KEY_BYTES.SEALED_WORKSPACE_KEY) ||
    !isBase64OfSize(share.kemCiphertext, HYBRID_KEY_BYTES.KEM_CIPHERTEXT)
  ) {
    throw new Error('Invalid key share');
  }
  assertSize(pqPrivateKey, HYBRID_KEY_BYTES.PRIVATE_KEY, 'hybrid private key');
  // A copy: a lock during the wait clears the caller's key
  const seed = pqPrivateKey.slice();
  let sharedSecret: Uint8Array | undefined;
  try {
    await sodium.ready;
    // The public key comes from the private key, never from the server
    const pair = sodium.crypto_kem_xwing_seed_keypair(seed);
    pair.privateKey.fill(0);
    const bound = contextBytes(context, await sha256(pair.publicKey));
    sharedSecret = sodium.crypto_kem_xwing_dec(fromBase64(share.kemCiphertext), seed);

    const sealed = fromBase64(share.encryptedKey);
    const opened = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toBuffer(sealed.subarray(0, CRYPTO_CONSTANTS.IV_LENGTH)),
        additionalData: toBuffer(bound),
      },
      await sealingKey(sharedSecret, bound, 'decrypt'),
      toBuffer(sealed.subarray(CRYPTO_CONSTANTS.IV_LENGTH))
    );
    return new Uint8Array(opened);
  } finally {
    seed.fill(0);
    sharedSecret?.fill(0);
  }
}

/**
 * Open a key share of any version, as the server sends it.
 *
 * @param share - The share, with its base64 fields
 * @param keys - The member's private keys
 * @param context - The workspace, and the signed-in member
 * @throws If the version is unknown, a key is missing, or the share does not open
 */
export async function openKeyShare(
  share: StoredKeyShare,
  keys: KeyShareKeys,
  context: KeyShareContext
): Promise<Uint8Array> {
  switch (share.version) {
    case KEY_SHARE_VERSION.CLASSICAL:
      await sodium.ready;
      return decryptFromSender(
        { encryptedKey: fromBase64(share.encryptedKey), nonce: fromBase64(share.nonce) },
        keys.privateKey,
        fromBase64(share.sharedByPublicKey)
      );
    case KEY_SHARE_VERSION.HYBRID:
      if (!keys.pqPrivateKey) throw new Error('This key share needs the hybrid private key');
      if (share.kemCiphertext === null) throw new Error('Invalid key share');
      return unwrapKeyFromShare(
        { encryptedKey: share.encryptedKey, kemCiphertext: share.kemCiphertext },
        keys.pqPrivateKey,
        context
      );
    default:
      throw new Error(`Unknown key share version: ${String(share.version)}`);
  }
}

/**
 * A short form of a member's public keys, for two people to compare: SHA-256 of both keys,
 * as six groups of five digits. It changes when the member gets a hybrid key.
 */
export async function keyFingerprint(
  publicKey: Uint8Array,
  pqPublicKey: Uint8Array | null
): Promise<string> {
  assertSize(publicKey, CRYPTO_CONSTANTS.KEY_LENGTH, 'public key');
  if (pqPublicKey) assertSize(pqPublicKey, HYBRID_KEY_BYTES.PUBLIC_KEY, 'hybrid public key');
  const digest = await sha256(concat(publicKey, pqPublicKey ?? new Uint8Array()));
  return Array.from({ length: 6 }, (_, group) => {
    const value = digest
      .subarray(group * 5, group * 5 + 5)
      .reduce((total, byte) => total * 256 + byte, 0);
    return String(value % 100_000).padStart(5, '0');
  }).join(' ');
}
