/**
 * Content format 2: how an end-to-end encrypted page syncs.
 *
 * The synced Yjs document ("envelope document") holds one root Y.Array of byte entries. Each
 * entry is a sealed Yjs update of the real document, which exists only in the browser. This
 * file holds the part that needs no key, so the server uses it too: the document name, and
 * the entry header, which is in the clear.
 *
 * Entry: [version 1][kind 1][salt 16][iv 12][AES-256-GCM ciphertext + tag 16]
 */

/** Organization.contentFormat and Page.yjsFormat. */
export const CONTENT_FORMAT_READABLE = 1;
export const CONTENT_FORMAT_ENVELOPE = 2;

/** The name of the one root type of an envelope document. */
export const ENVELOPE_ARRAY = 'e2ee';
/** The last part of the document name of an envelope document. */
export const ENVELOPE_NAME_SUFFIX = 'e2ee2';

export const ENTRY_VERSION = 1;
/** One or more updates, merged. */
export const ENTRY_KIND_UPDATE = 0;
/** The whole state of the document, written by a compaction. */
export const ENTRY_KIND_SNAPSHOT = 1;
export type EntryKind = typeof ENTRY_KIND_UPDATE | typeof ENTRY_KIND_SNAPSHOT;

export const ENTRY_SALT_BYTES = 16;
export const ENTRY_IV_BYTES = 12;
export const ENTRY_TAG_BYTES = 16;
export const ENTRY_HEADER_BYTES = 2 + ENTRY_SALT_BYTES + ENTRY_IV_BYTES;
/** What an entry takes above the bytes that it seals. */
export const ENTRY_OVERHEAD_BYTES = ENTRY_HEADER_BYTES + ENTRY_TAG_BYTES;

/** The bytes are not an entry of a known version and kind. */
export class SyncEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncEntryError';
  }
}

/**
 * Read the kind of an entry from its header. This proves nothing about the sealed bytes: only
 * a holder of the workspace key can tell whether they open.
 * @throws SyncEntryError
 */
export function readEntryKind(entry: Uint8Array): EntryKind {
  if (entry.length < ENTRY_OVERHEAD_BYTES) {
    throw new SyncEntryError(`entry too short: ${entry.length} bytes`);
  }
  if (entry[0] !== ENTRY_VERSION) throw new SyncEntryError(`unknown entry version ${entry[0]}`);
  const kind = entry[1];
  if (kind !== ENTRY_KIND_UPDATE && kind !== ENTRY_KIND_SNAPSHOT) {
    throw new SyncEntryError(`unknown entry kind ${kind}`);
  }
  return kind;
}

/** The last part of the name of an envelope document: it says which key seals the entries. */
export function envelopeNameSuffix(keyEpoch: number): string {
  if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 1) throw new Error('invalid key number');
  return keyEpoch === 1 ? ENVELOPE_NAME_SUFFIX : `${ENVELOPE_NAME_SUFFIX}.${keyEpoch}`;
}

/**
 * The name under which an envelope document syncs. Format 1 uses the first three parts.
 * @param keyEpoch the number of the workspace key that seals the entries, from the key itself.
 *   It has no default: a wrong name would mix the entries of two keys. The first key has no
 *   number in the name
 */
export function envelopeDocumentName(
  organizationId: string,
  pageId: string,
  lineage: string,
  keyEpoch: number
): string {
  const suffix = envelopeNameSuffix(keyEpoch);
  for (const part of [organizationId, pageId, lineage]) {
    if (!part || part.includes('/')) throw new Error('invalid part of a document name');
  }
  return `${organizationId}/${pageId}/${lineage}/${suffix}`;
}

/** The key number in the last part of a name, or null when it is not one of an envelope document. */
export function keyEpochOfSuffix(suffix: string): number | null {
  if (suffix === ENVELOPE_NAME_SUFFIX) return 1;
  const match = /^e2ee2\.([1-9]\d{0,8})$/.exec(suffix);
  const keyEpoch = match ? Number(match[1]) : 1;
  // One name for each document: "e2ee2.1" would be a second one
  return keyEpoch === 1 ? null : keyEpoch;
}
