/**
 * The stored forms of a workspace key share. The server checks them with no crypto code;
 * crypto/hybrid.ts writes and opens them.
 *
 * - Version 1: X25519 box. `encryptedKey`, `nonce` and `sharedByPublicKey`.
 * - Version 2: X-Wing (X25519 with ML-KEM-768). `encryptedKey` is [iv 12][AES-256-GCM
 *   ciphertext 32 + tag 16], and `kemCiphertext` is the X-Wing ciphertext. The two other
 *   fields of version 1 are empty, so that a client that knows only version 1 fails.
 */
export const KEY_SHARE_VERSION = { CLASSICAL: 1, HYBRID: 2 } as const;

/**
 * Which key formats this client can use. Raise it when an older client can no longer
 * work with the stored keys. The server asks for at least its own number.
 */
export const E2EE_CLIENT_VERSION = 2;

/** Byte lengths of the version 2 values, before base64. */
export const HYBRID_KEY_BYTES = {
  PUBLIC_KEY: 1216,
  /** The X-Wing seed: the expanded key is never stored */
  PRIVATE_KEY: 32,
  /** AES-KW adds 8 bytes */
  WRAPPED_PRIVATE_KEY: 40,
  KEM_CIPHERTEXT: 1120,
  SEALED_WORKSPACE_KEY: 60,
  /** SHA-256 of the public key of the recipient */
  RECIPIENT_KEY_HASH: 32,
} as const;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** True for standard base64, with padding, of exactly this many bytes. */
export function isBase64OfSize(text: string, bytes: number): boolean {
  if (text.length !== 4 * Math.ceil(bytes / 3) || !BASE64.test(text)) return false;
  const decoded = atob(text);
  // The second check rejects stray bits, which the decoder lets pass
  return decoded.length === bytes && btoa(decoded) === text;
}
