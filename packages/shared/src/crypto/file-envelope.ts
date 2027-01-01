/**
 * File encryption for encrypted workspaces.
 *
 * Each file gets its own AES-256-GCM key: HKDF-SHA-256 of the workspace key with
 * a random salt. A key thus seals one message, and files do not count against the
 * AES-GCM limit of the workspace key. The tag also covers the header and the
 * workspace id. See utils/file-envelope.ts for the layout.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { FILE_ENVELOPE, fileEnvelopePrefix, isSealedFile } from '../utils/file-envelope.js';
import { CRYPTO_CONSTANTS } from './types.js';

const KEY_INFO = new TextEncoder().encode('librediary/e2ee/file/v1');

/** A copy of the bytes, in the type that Web Crypto takes. */
export function toBuffer(data: Uint8Array): ArrayBuffer {
  return new Uint8Array(data).buffer as ArrayBuffer;
}

/** Copies the key before the first wait, so that a lock cannot change it half way. */
export function copyWorkspaceKey(workspaceKey: Uint8Array): ArrayBuffer {
  if (workspaceKey.length !== CRYPTO_CONSTANTS.KEY_LENGTH) {
    throw new Error(`The workspace key must be ${CRYPTO_CONSTANTS.KEY_LENGTH} bytes`);
  }
  // A lock fills the key with zeros: anybody can open what is sealed under that
  if (workspaceKey.every((byte) => byte === 0)) throw new Error('The workspace key was cleared');
  return toBuffer(workspaceKey);
}

/** The AES-256-GCM key of one message. `info` keeps the uses of the workspace key apart. */
export async function messageKey(
  workspaceKey: ArrayBuffer,
  info: Uint8Array,
  salt: Uint8Array,
  usage: 'encrypt' | 'decrypt'
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', workspaceKey, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: toBuffer(salt), info: toBuffer(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
}

function associatedData(orgId: string): ArrayBuffer {
  return toBuffer(
    Uint8Array.from([...fileEnvelopePrefix(), ...new TextEncoder().encode(`|org:${orgId}`)])
  );
}

/** Encrypt the bytes of a file for a workspace. */
export async function sealFile(
  plaintext: Uint8Array,
  workspaceKey: Uint8Array,
  orgId: string
): Promise<Uint8Array> {
  const rawKey = copyWorkspaceKey(workspaceKey);
  const salt = crypto.getRandomValues(
    new Uint8Array(FILE_ENVELOPE.IV_START - FILE_ENVELOPE.SALT_START)
  );
  const iv = crypto.getRandomValues(new Uint8Array(CRYPTO_CONSTANTS.IV_LENGTH));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(orgId) },
    await messageKey(rawKey, KEY_INFO, salt, 'encrypt'),
    toBuffer(plaintext)
  );

  const sealed = new Uint8Array(FILE_ENVELOPE.HEADER_LENGTH + ciphertext.byteLength);
  sealed.set(fileEnvelopePrefix());
  sealed.set(salt, FILE_ENVELOPE.SALT_START);
  sealed.set(iv, FILE_ENVELOPE.IV_START);
  sealed.set(new Uint8Array(ciphertext), FILE_ENVELOPE.HEADER_LENGTH);
  return sealed;
}

/**
 * Decrypt a sealed file.
 * @throws when the bytes are not a sealed file, or do not open with this key and workspace
 */
export async function openFile(
  sealed: Uint8Array,
  workspaceKey: Uint8Array,
  orgId: string
): Promise<Uint8Array> {
  if (!isSealedFile(sealed)) throw new Error('The bytes are not a sealed file');
  const rawKey = copyWorkspaceKey(workspaceKey);
  const salt = sealed.subarray(FILE_ENVELOPE.SALT_START, FILE_ENVELOPE.IV_START);
  const iv = sealed.subarray(FILE_ENVELOPE.IV_START, FILE_ENVELOPE.HEADER_LENGTH);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toBuffer(iv), additionalData: associatedData(orgId) },
    await messageKey(rawKey, KEY_INFO, salt, 'decrypt'),
    toBuffer(sealed.subarray(FILE_ENVELOPE.HEADER_LENGTH))
  );
  return new Uint8Array(plaintext);
}
