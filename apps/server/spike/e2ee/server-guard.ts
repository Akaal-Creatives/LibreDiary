/**
 * SPIKE (LD-19.1), never merged. What the server checks in an encrypted (format 2) workspace.
 *
 * Every sync step 2 and update must hold only:
 * - items of the root Y.Array "e2ee" (or items whose parent comes from their origin), with
 * - content that is binary (ContentBinary), or deleted/GC structs and delete sets.
 * Anything else (a Y.Text, a map key, an XML fragment, a nested type, a string) is refused
 * before Hocuspocus applies it. Hook: beforeSync (it receives the message type and payload,
 * runs before readSyncStep2/readUpdate, and a throw there closes the connection).
 */
import * as Y from 'yjs';
import { ARRAY_NAME } from './bridge.js';
import { EntryError, entryKind } from './envelope.js';

export class EnvelopeViolation extends Error {
  readonly reason = 'e2ee-plain-content-refused';
}

const SYNC_STEP_1 = 0;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

export function assertEnvelopeOnly(update: Uint8Array): void {
  const { structs } = Y.decodeUpdate(update);
  for (const struct of structs) {
    if (struct instanceof Y.GC || struct instanceof Y.Skip) continue;
    if (!(struct instanceof Y.Item)) throw new EnvelopeViolation('unknown struct');
    // decodeUpdate leaves the root type name (a string) here; the type says AbstractType | ID.
    const parent = struct.parent as unknown;
    // With an origin, the parent is not encoded; it is the parent of the origin, which by
    // induction is the e2ee array (every earlier item passed this check).
    if (parent !== null && parent !== ARRAY_NAME) {
      throw new EnvelopeViolation(`item in root type "${String(parent)}"`);
    }
    if (struct.parentSub !== null) throw new EnvelopeViolation('map key in an encrypted document');
    const content = struct.content;
    if (content instanceof Y.ContentDeleted) continue;
    if (content instanceof Y.ContentBinary) {
      // The header is in the clear: a known version and kind, and room for the tag.
      try {
        entryKind(content.content);
      } catch (error) {
        if (error instanceof EntryError) throw new EnvelopeViolation(error.message);
        throw error;
      }
      continue;
    }
    throw new EnvelopeViolation(`content ${content.constructor.name} in an encrypted document`);
  }
}

/** For the beforeSync hook. The payload is a var-length byte array for step 2 and update. */
export function checkSyncMessage(type: number, payload: Uint8Array): void {
  if (type === SYNC_STEP_1) return;
  if (type !== SYNC_STEP_2 && type !== SYNC_UPDATE) {
    throw new EnvelopeViolation(`unknown sync message type ${type}`);
  }
  assertEnvelopeOnly(payload);
}

/** The whole stored document: only the e2ee array, only bytes. */
export function assertStoredDocIsEnvelopeOnly(doc: Y.Doc): void {
  for (const name of doc.share.keys()) {
    if (name !== ARRAY_NAME) throw new EnvelopeViolation(`stored document holds root "${name}"`);
  }
  assertEnvelopeOnly(Y.encodeStateAsUpdate(doc));
}

/** Document names: "orgId/pageId/lineage/e2ee2". Three parts is an old client. */
export function parseE2eeName(name: string): { orgId: string; pageId: string; lineage: string } {
  const parts = name.split('/');
  if (parts.length === 3) {
    throw Object.assign(new Error('update-or-reload'), { reason: 'update-or-reload' });
  }
  if (parts.length !== 4 || parts[3] !== 'e2ee2' || parts.some((p) => !p)) {
    throw Object.assign(new Error('bad-document-name'), { reason: 'bad-document-name' });
  }
  return { orgId: parts[0]!, pageId: parts[1]!, lineage: parts[2]! };
}
