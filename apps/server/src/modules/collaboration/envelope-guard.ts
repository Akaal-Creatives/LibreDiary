/**
 * What the server checks in an envelope document (content format 2), where it holds no key.
 * Such a document may hold one root array of sealed entries and nothing else, so that no
 * readable Yjs content reaches the memory or the database of the server. Yjs work only: no
 * I/O. The messages of the errors never hold anything that a client sent.
 */
import * as Y from 'yjs';
import { ENTRY_KIND_SNAPSHOT, ENVELOPE_ARRAY, readEntryKind } from '@librediary/shared/utils';

/** Why a sync message is refused. The close message carries it to the browser. */
export type EnvelopeRefusalReason = 'plain-content-refused' | 'entry-too-large' | 'document-full';

export class EnvelopeRefusal extends Error {
  constructor(
    readonly reason: EnvelopeRefusalReason,
    detail: string
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'EnvelopeRefusal';
  }
}

export interface EnvelopeLimits {
  entryMaxBytes: number;
  documentMaxBytes: number;
}

// The sync message types of y-protocols
const SYNC_STEP_1 = 0;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

/** More than one update can add to an encoded document beside its own bytes. */
const MERGE_SLACK_BYTES = 128;

const plain = (detail: string) => new EnvelopeRefusal('plain-content-refused', detail);

interface UpdateSummary {
  largestEntry: number;
  /** The update adds no entry, or it is a compaction: a snapshot and the deletes it covers. */
  freesSpace: boolean;
}

/** The size of the entry in an item, or null for an item that holds deleted content. */
function checkItem(item: Y.Item): { bytes: number; snapshot: boolean } | null {
  // decodeUpdate leaves the name of a root type as a string here, where the types say
  // AbstractType or ID. It is null when the item names a neighbour: the item then has the
  // parent of that neighbour, which passed this same check, also when it arrives later
  const parent = item.parent as unknown;
  if (parent !== null && parent !== ENVELOPE_ARRAY) throw plain('an item outside the entry array');
  if (item.parentSub !== null) throw plain('a map key');
  if (item.content instanceof Y.ContentDeleted) return null;
  if (!(item.content instanceof Y.ContentBinary)) throw plain('content that is not an entry');
  const entry = item.content.content;
  try {
    return { bytes: entry.byteLength, snapshot: readEntryKind(entry) === ENTRY_KIND_SNAPSHOT };
  } catch {
    throw plain('bytes with no valid entry header');
  }
}

/**
 * Refuse an update that holds anything but sealed entries and deletions. The answer does not
 * depend on the document, so it also holds for structs that must wait for others.
 * @throws EnvelopeRefusal
 */
function checkUpdate(update: Uint8Array): UpdateSummary {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    throw plain('bytes that are not a Yjs update');
  }
  let entries = 0;
  let largestEntry = 0;
  let hasSnapshot = false;
  for (const struct of decoded.structs) {
    if (struct instanceof Y.GC || struct instanceof Y.Skip) continue;
    const entry = checkItem(struct);
    if (!entry) continue;
    entries += 1;
    largestEntry = Math.max(largestEntry, entry.bytes);
    hasSnapshot ||= entry.snapshot;
  }
  return {
    largestEntry,
    freesSpace: entries === 0 || (hasSnapshot && decoded.ds.clients.size > 0),
  };
}

/**
 * An upper estimate of the encoded size of each open document: its size when it was last
 * measured, and the bytes accepted since. It saves an encode of the document for each message.
 */
const sizeEstimates = new WeakMap<Y.Doc, number>();

/** The encoded size before and after an update, on a copy. Waiting structs count. */
function sizesAround(state: Uint8Array, update: Uint8Array): { before: number; after: number } {
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, state);
    const before = Y.encodeStateAsUpdate(copy).byteLength;
    Y.applyUpdate(copy, update);
    return { before, after: Y.encodeStateAsUpdate(copy).byteLength };
  } catch {
    throw plain('an update that does not apply');
  } finally {
    copy.destroy();
  }
}

/**
 * The limit holds for the document as it is after the update. An update that does not make
 * the document larger always passes. One that frees space can go over the limit by one entry:
 * two browsers that compact at the same moment leave two snapshots for a short time.
 * @throws EnvelopeRefusal
 */
function checkDocumentSize(
  document: Y.Doc,
  update: Uint8Array,
  freesSpace: boolean,
  { entryMaxBytes, documentMaxBytes }: EnvelopeLimits
): void {
  const added = update.byteLength + MERGE_SLACK_BYTES;
  const estimate = sizeEstimates.get(document);
  if (estimate !== undefined && estimate + added <= documentMaxBytes) {
    sizeEstimates.set(document, estimate + added);
    return;
  }

  const state = Y.encodeStateAsUpdate(document);
  if (state.byteLength + added <= documentMaxBytes) {
    sizeEstimates.set(document, state.byteLength + added);
    return;
  }

  const { before, after } = sizesAround(state, update);
  const limit = freesSpace ? documentMaxBytes + entryMaxBytes : documentMaxBytes;
  if (after > before && after > limit) {
    throw new EnvelopeRefusal('document-full', `${after} bytes, and the limit is ${limit}`);
  }
  sizeEstimates.set(document, after + MERGE_SLACK_BYTES);
}

/**
 * The check of a sync message, before it is applied. `limits` is null for a connection that
 * may only read: nothing it sends is applied, so there is no size to judge.
 * @throws EnvelopeRefusal
 */
export function checkSyncMessage(
  document: Y.Doc,
  type: number,
  payload: Uint8Array,
  limits: EnvelopeLimits | null
): void {
  // Step 1 carries a state vector: client ids and counts
  if (type === SYNC_STEP_1) return;
  if (type !== SYNC_STEP_2 && type !== SYNC_UPDATE) throw plain('an unknown sync message type');
  const { largestEntry, freesSpace } = checkUpdate(payload);
  if (!limits) return;
  if (largestEntry > limits.entryMaxBytes) {
    throw new EnvelopeRefusal(
      'entry-too-large',
      `${largestEntry} bytes, and the limit is ${limits.entryMaxBytes}`
    );
  }
  checkDocumentSize(document, payload, freesSpace, limits);
}

/**
 * Refuse stored bytes that are not an envelope document, before they are applied.
 * @throws EnvelopeRefusal
 */
export function assertEnvelopeBytes(state: Uint8Array): void {
  checkUpdate(state);
}

/**
 * Refuse bytes that a client sends as the whole state of a new page, unless they are an
 * envelope document with at least one entry and nothing that waits for a missing part: the
 * page would open empty.
 * @throws EnvelopeRefusal
 */
export function assertNewEnvelope(state: Uint8Array, limits: EnvelopeLimits): void {
  const { largestEntry } = checkUpdate(state);
  if (largestEntry > limits.entryMaxBytes) {
    throw new EnvelopeRefusal('entry-too-large', `${largestEntry} bytes`);
  }
  if (state.byteLength > limits.documentMaxBytes) {
    throw new EnvelopeRefusal('document-full', `${state.byteLength} bytes`);
  }
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, state);
    const { pendingStructs, pendingDs } = document.store;
    if (pendingStructs || pendingDs) throw plain('a part that waits for a missing one');
    if (document.getArray(ENVELOPE_ARRAY).length === 0) throw plain('no entry');
  } finally {
    document.destroy();
  }
}

/**
 * The bytes of a whole envelope document, also of what waits in it for missing structs. It
 * refuses a document that got other content by a way that checkSyncMessage does not see.
 * @throws EnvelopeRefusal
 */
export function encodeEnvelopeDocument(document: Y.Doc): Uint8Array {
  for (const name of document.share.keys()) {
    if (name !== ENVELOPE_ARRAY) throw plain('a root type that is not the entry array');
  }
  const state = Y.encodeStateAsUpdate(document);
  checkUpdate(state);
  return state;
}
