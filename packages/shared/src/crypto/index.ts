/**
 * LibreDiary E2EE Crypto Module
 *
 * Client-side encryption primitives for end-to-end encryption.
 * The server never has access to decryption keys.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

export { deriveKeyFromPassphrase, deriveKeyFromPassphraseWithSalt } from './key-derivation.js';
export { encrypt, decrypt, generateKey, serialise, deserialise } from './symmetric.js';
export { sealFile, openFile } from './file-envelope.js';
export { sealSyncEntry, openSyncEntry, type OpenedSyncEntry } from './sync-entry.js';
// This entry point is a bundle of its own: `instanceof` needs the class from here
export { SyncEntryError } from '../utils/sync-entry.js';
export { wrapKey, unwrapKey } from './key-wrap.js';
export { generateKeyPair, encryptForRecipient, decryptFromSender } from './asymmetric.js';
export {
  generateHybridKeyPair,
  wrapKeyForRecipient,
  unwrapKeyFromShare,
  openKeyShare,
  keyFingerprint,
} from './hybrid.js';
export { generateRecoveryKey, recoverMasterKey } from './recovery.js';
export * from './types.js';
