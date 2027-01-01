/**
 * Encryption of one entry of an envelope document (content format 2).
 *
 * Each entry gets its own AES-256-GCM key: HKDF-SHA-256 of the workspace key with a random
 * salt, as for files. The tag also covers the version, the kind, the content format and the
 * workspace, but not the page, so that the server can copy a page without a key. See
 * utils/sync-entry.ts for the layout.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import {
  CONTENT_FORMAT_ENVELOPE,
  ENTRY_HEADER_BYTES,
  ENTRY_IV_BYTES,
  ENTRY_OVERHEAD_BYTES,
  ENTRY_SALT_BYTES,
  ENTRY_VERSION,
  type EntryKind,
  SyncEntryError,
  readEntryKind,
} from '../utils/sync-entry.js';
import { copyWorkspaceKey, messageKey, toBuffer } from './file-envelope.js';

const KEY_INFO = new TextEncoder().encode('librediary/e2ee/entry/v1');
const SALT_START = 2;
const IV_START = SALT_START + ENTRY_SALT_BYTES;

export interface OpenedSyncEntry {
  kind: EntryKind;
  bytes: Uint8Array;
}

/** The workspace comes last, so that no workspace ID can look like another field. */
function associatedData(orgId: string, kind: EntryKind): ArrayBuffer {
  return toBuffer(
    new TextEncoder().encode(
      `librediary/e2ee/entry|v${ENTRY_VERSION}|kind:${kind}|format:${CONTENT_FORMAT_ENVELOPE}|org:${orgId}`
    )
  );
}

/** Seal a Yjs update, or the whole state of a document, for a workspace. */
export async function sealSyncEntry(
  workspaceKey: Uint8Array,
  orgId: string,
  kind: EntryKind,
  bytes: Uint8Array
): Promise<Uint8Array> {
  const rawKey = copyWorkspaceKey(workspaceKey);
  const entry = new Uint8Array(ENTRY_OVERHEAD_BYTES + bytes.length);
  entry[0] = ENTRY_VERSION;
  entry[1] = kind;
  readEntryKind(entry);
  const salt = crypto.getRandomValues(entry.subarray(SALT_START, IV_START));
  const iv = crypto.getRandomValues(entry.subarray(IV_START, IV_START + ENTRY_IV_BYTES));

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toBuffer(iv), additionalData: associatedData(orgId, kind) },
    await messageKey(rawKey, KEY_INFO, salt, 'encrypt'),
    toBuffer(bytes)
  );
  entry.set(new Uint8Array(ciphertext), ENTRY_HEADER_BYTES);
  return entry;
}

/**
 * Open a sealed entry.
 * @throws SyncEntryError when the entry can never open with this key and workspace. Any other
 * error says nothing about the entry: the key was cleared, for example.
 */
export async function openSyncEntry(
  workspaceKey: Uint8Array,
  orgId: string,
  entry: Uint8Array
): Promise<OpenedSyncEntry> {
  const kind = readEntryKind(entry);
  const rawKey = copyWorkspaceKey(workspaceKey);
  // A copy, so that a change of the caller's array during the wait has no effect
  const sealed = entry.slice();
  const key = await messageKey(rawKey, KEY_INFO, sealed.subarray(SALT_START, IV_START), 'decrypt');
  let bytes: ArrayBuffer;
  try {
    bytes = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toBuffer(sealed.subarray(IV_START, ENTRY_HEADER_BYTES)),
        additionalData: associatedData(orgId, kind),
      },
      key,
      toBuffer(sealed.subarray(ENTRY_HEADER_BYTES))
    );
  } catch {
    // Web Crypto gives no reason here
    throw new SyncEntryError('the entry does not open with this key and workspace');
  }
  return { kind, bytes: new Uint8Array(bytes) };
}
