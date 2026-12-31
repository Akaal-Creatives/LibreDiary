/**
 * The stored form of an uploaded file in an encrypted workspace:
 *
 *   ["LDFE"][version 1][salt 16][iv 12][AES-256-GCM ciphertext + tag 16]
 *
 * The header is readable, so that the server and the browser can tell a sealed
 * file from a plain one with no key. crypto/file-envelope.ts writes and opens it.
 */
const MAGIC = [0x4c, 0x44, 0x46, 0x45]; // "LDFE"

export const FILE_ENVELOPE = {
  VERSION: 1,
  SALT_START: 5,
  IV_START: 21,
  HEADER_LENGTH: 33,
  TAG_LENGTH: 16,
} as const;

/** How many bytes sealing adds to a file. */
export const FILE_ENVELOPE_OVERHEAD = FILE_ENVELOPE.HEADER_LENGTH + FILE_ENVELOPE.TAG_LENGTH;

/** The readable start of a sealed file: also authenticated by the tag. */
export function fileEnvelopePrefix(): Uint8Array {
  return Uint8Array.from([...MAGIC, FILE_ENVELOPE.VERSION]);
}

/** True for bytes in the form above. It does not prove that a key opens them. */
export function isSealedFile(bytes: Uint8Array): boolean {
  return (
    bytes.length >= FILE_ENVELOPE_OVERHEAD &&
    fileEnvelopePrefix().every((byte, at) => bytes[at] === byte)
  );
}
