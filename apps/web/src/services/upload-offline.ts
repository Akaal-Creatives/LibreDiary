/**
 * Images added to a page while offline.
 *
 * - The bytes wait in the `uploadOutbox` store. In an encrypted workspace the
 *   entry holds the ciphertext that the queue will send: every retry sends the
 *   same bytes, as the Idempotency-Key requires. The preview decrypts them.
 * - The page holds the image with the src `pending-upload:{id}`. The editor
 *   shows the local bytes; other people see a placeholder until the upload.
 * - On reconnect the queue uploads oldest first with the entry id as the
 *   Idempotency-Key, so a retried upload stores no second file. The entry then
 *   keeps the server URL until an open editor of the page swaps the src.
 *
 * Every write takes an epoch (localWriteEpoch()) so nothing lands after a wipe.
 */

import { isSealedFile } from '@librediary/shared/utils';
import { useEncryption } from '@/composables/useEncryption';
import type { WorkspaceKeyState } from '@/composables/useWorkspaceCipher';
import { ApiError } from './api';
import { WORKSPACE_REFUSALS } from './offline-errors';
import {
  sealForUpload,
  uploadReadableFile,
  uploadSealedFile,
  WorkspaceEncryptedError,
} from './secure-files';
import {
  localWriteEpoch,
  openLocalDb,
  openLocalDbForWrite,
  type UploadOutboxEntry,
} from './local-db';

export type { UploadOutboxEntry } from './local-db';

/** Image src prefix of a queued image. */
const PENDING_UPLOAD_PREFIX = 'pending-upload:';

export function pendingUploadSrc(id: string): string {
  return `${PENDING_UPLOAD_PREFIX}${id}`;
}

/** The queue id in a `pending-upload:{id}` src, or null for any other src. */
export function pendingUploadId(src: unknown): string | null {
  if (typeof src !== 'string' || !src.startsWith(PENDING_UPLOAD_PREFIX)) return null;
  const id = src.slice(PENDING_UPLOAD_PREFIX.length);
  return id.length > 0 ? id : null;
}

/** What the queue asks about a workspace. */
export interface QueueKeys {
  /** 'unknown': the member is not in that workspace, as far as this tab knows. */
  state: (orgId: string) => Promise<WorkspaceKeyState | { kind: 'unknown' }>;
  /** The key, also of a workspace whose encryption was turned off; null while locked. */
  key: (orgId: string) => Promise<Uint8Array | null>;
}

export interface QueueUploadInput {
  id: string;
  orgId: string;
  pageId: string | null;
  file: File;
  /** The workspace key in an encrypted workspace; null in a plain one. */
  key: Uint8Array | null;
}

/** Queue an image. Resolves false when a wipe ran since `epoch`. */
export async function queueUpload(
  userId: string,
  input: QueueUploadInput,
  epoch: number = localWriteEpoch()
): Promise<boolean> {
  const { file, key, orgId } = input;
  const plain = new Uint8Array(await file.arrayBuffer());
  const { bytes: data, type } = key
    ? await sealForUpload(orgId, { name: file.name, type: file.type, bytes: plain }, key)
    : { bytes: plain, type: file.type };
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  await db.add('uploadOutbox', {
    id: input.id,
    orgId,
    pageId: input.pageId,
    name: file.name,
    type,
    data,
    encrypted: key !== null,
    queuedAt: new Date().toISOString(),
  });
  return true;
}

/** Queued images, oldest first. */
export async function listUploads(userId: string): Promise<UploadOutboxEntry[]> {
  const db = await openLocalDb(userId);
  const all = await db.getAll('uploadOutbox');
  return all.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

/**
 * The image bytes of an entry. An entry of an earlier release holds the form that local
 * copies have, not the form of an upload.
 */
async function plainBytes(entry: UploadOutboxEntry, key: Uint8Array): Promise<Uint8Array> {
  const encryption = useEncryption();
  return isSealedFile(entry.data)
    ? encryption.openFile(entry.data, key, entry.orgId)
    : encryption.decryptBinary(entry.data, key);
}

/**
 * The image bytes of a queued entry, decrypted. Null when there is no such
 * entry (another person's image) or the workspace is locked.
 */
export async function loadUploadBlob(
  userId: string,
  id: string,
  keyFor: QueueKeys['key']
): Promise<Blob | null> {
  const db = await openLocalDb(userId);
  const entry = await db.get('uploadOutbox', id);
  if (!entry) return null;
  let bytes = entry.data;
  if (entry.encrypted) {
    const key = await keyFor(entry.orgId);
    if (!key) return null;
    bytes = await plainBytes(entry, key);
  }
  return new Blob([bytes as BlobPart], { type: entry.type });
}

/** Forget an entry: its src was swapped in the page, or it was refused. */
export async function removeUpload(
  userId: string,
  id: string,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  await db.delete('uploadOutbox', id);
}

/** Change a stored entry. Resolves false when it, or the right to write, is gone. */
async function updateEntry(
  userId: string,
  id: string,
  change: Partial<UploadOutboxEntry>,
  epoch: number
): Promise<boolean> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  const tx = db.transaction('uploadOutbox', 'readwrite');
  const entry = await tx.store.get(id);
  // Removed meanwhile (another tab swapped it): nothing to change
  if (entry) await tx.store.put({ ...entry, ...change });
  await tx.done;
  return entry !== undefined;
}

/**
 * Errors after which the upload can never succeed: the entry is dropped and
 * reported. Every other error stops the replay; the entry waits for the next try.
 */
const PERMANENT_ERRORS = new Set([
  'FILE_TOO_LARGE',
  'FILE_TYPE_NOT_ALLOWED',
  'IDEMPOTENCY_KEY_REUSED',
  'INVALID_IDEMPOTENCY_KEY',
  'NO_FILE',
  'VALIDATION_ERROR',
  'FORBIDDEN',
  'NOT_FOUND',
  // The user can only view the page now
  'PAGE_READ_ONLY',
  // The page was purged while the image waited in the queue
  'PAGE_NOT_FOUND',
  ...WORKSPACE_REFUSALS,
]);

export interface UploadReplayResult {
  /** Entries the server stored in this run. */
  uploaded: UploadOutboxEntry[];
  /** Entries the server refused for good, with the error code. */
  dropped: { entry: UploadOutboxEntry; code: string }[];
  /** The replay stopped early (network, locked workspace); the rest waits. */
  stopped: boolean;
}

/**
 * Upload every queued image of the user, oldest first. A Web Lock lets one
 * tab at a time do this, and the next one reads the queue after the lock is
 * free, so no image is sent twice.
 */
export async function replayUploads(
  userId: string,
  keys: QueueKeys,
  epoch: number = localWriteEpoch()
): Promise<UploadReplayResult> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const run = () => replayUnlocked(userId, keys, epoch);
  if (!locks) return run();
  return locks.request(`librediary:upload-outbox:${userId}`, run);
}

type UploadOutcome =
  | { kind: 'stored'; url: string }
  | { kind: 'refused'; code: string }
  | { kind: 'stop' }
  | { kind: 'skip' };

/**
 * An entry of an encrypted workspace with the ciphertext to send. An entry without it (queued
 * by an earlier release, or before the workspace was encrypted) is sealed one time, and that
 * is stored before the first send: new ciphertext on a retry would be another file to the
 * server, which would refuse it. Null when the entry can no longer be stored.
 */
async function sealedEntry(
  userId: string,
  entry: UploadOutboxEntry,
  key: Uint8Array,
  epoch: number
): Promise<UploadOutboxEntry | null> {
  if (isSealedFile(entry.data)) return entry;
  const bytes = entry.encrypted ? await plainBytes(entry, key) : entry.data;
  const { bytes: data, type } = await sealForUpload(
    entry.orgId,
    { name: entry.name, type: entry.type, bytes },
    key
  );
  const change = { data, type, encrypted: true };
  return (await updateEntry(userId, entry.id, change, epoch)) ? { ...entry, ...change } : null;
}

/** Send the bytes of one entry in the form that its workspace takes. */
async function sendEntry(
  userId: string,
  entry: UploadOutboxEntry,
  keys: QueueKeys,
  epoch: number
): Promise<UploadOutcome> {
  const options = entry.pageId ? { pageId: entry.pageId } : {};
  const state = await keys.state(entry.orgId);
  let sent: Awaited<ReturnType<typeof uploadReadableFile>>;
  switch (state.kind) {
    case 'unknown':
      return { kind: 'skip' };
    case 'locked':
      return { kind: 'stop' };
    case 'key': {
      const sealed = await sealedEntry(userId, entry, state.key, epoch);
      if (!sealed) return { kind: 'stop' };
      sent = await uploadSealedFile(
        entry.orgId,
        entry.name,
        { bytes: sealed.data, type: sealed.type },
        options,
        undefined,
        // Not the plain id: an earlier release may have sent the readable image under it
        `${entry.id}-sealed`
      );
      break;
    }
    case 'plain': {
      const blob = await loadUploadBlob(userId, entry.id, keys.key);
      // Queued while the workspace was encrypted, and this tab has no key
      if (!blob) return { kind: 'stop' };
      const file = new File([blob], entry.name, { type: entry.type });
      sent = await uploadReadableFile(entry.orgId, file, options, undefined, entry.id);
      break;
    }
    default: {
      const unknown: never = state;
      throw new Error(`Unknown workspace state: ${JSON.stringify(unknown)}`);
    }
  }
  if (!sent.file.url) throw new Error(`Uploaded file ${sent.file.id} has no URL`);
  return { kind: 'stored', url: sent.file.url };
}

/** Send one queued image. A programmer error (not an ApiError) is thrown. */
async function uploadEntry(
  userId: string,
  entry: UploadOutboxEntry,
  keys: QueueKeys,
  epoch: number
): Promise<UploadOutcome> {
  try {
    try {
      return await sendEntry(userId, entry, keys, epoch);
    } catch (error) {
      if (!(error instanceof WorkspaceEncryptedError)) throw error;
      if ((await keys.state(entry.orgId)).kind === 'plain') return { kind: 'stop' };
      // The workspace is known to be encrypted now: this seals the image, or waits for the key
      return await sendEntry(userId, entry, keys, epoch);
    }
  } catch (error) {
    if (error instanceof WorkspaceEncryptedError) return { kind: 'stop' };
    if (!(error instanceof ApiError)) throw error;
    return PERMANENT_ERRORS.has(error.code)
      ? { kind: 'refused', code: error.code }
      : { kind: 'stop' };
  }
}

async function replayUnlocked(
  userId: string,
  keys: QueueKeys,
  epoch: number
): Promise<UploadReplayResult> {
  const result: UploadReplayResult = { uploaded: [], dropped: [], stopped: false };
  for (const entry of await listUploads(userId)) {
    if (entry.url) continue;
    if (!(await openLocalDbForWrite(userId, epoch))) {
      result.stopped = true;
      break;
    }
    const outcome = await uploadEntry(userId, entry, keys, epoch);
    if (outcome.kind === 'skip') continue;
    if (outcome.kind === 'stop') {
      result.stopped = true;
      break;
    }
    if (outcome.kind === 'refused') {
      await removeUpload(userId, entry.id, epoch);
      result.dropped.push({ entry, code: outcome.code });
      continue;
    }
    const { url } = outcome;
    await updateEntry(userId, entry.id, { url }, epoch);
    result.uploaded.push({ ...entry, url });
  }
  return result;
}
