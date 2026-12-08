/**
 * Images added to a page while offline.
 *
 * - The bytes wait in the `uploadOutbox` store. In an encrypted workspace they
 *   are encrypted with the workspace key, like the local copy of the page.
 * - The page holds the image with the src `pending-upload:{id}`. The editor
 *   shows the local bytes; other people see a placeholder until the upload.
 * - On reconnect the queue uploads oldest first with the entry id as the
 *   Idempotency-Key, so a retried upload stores no second file. The entry then
 *   keeps the server URL until an open editor of the page swaps the src.
 *
 * Every write takes an epoch (localWriteEpoch()) so nothing lands after a wipe.
 */

import type { DocCipher } from './local-ydoc';
import { ApiError } from './api';
import { WORKSPACE_REFUSALS } from './offline-errors';
import { filesService } from './files.service';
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

/** Returns the workspace cipher, or null while the workspace is locked. */
export type CipherFor = (orgId: string) => Promise<DocCipher | null>;

export interface QueueUploadInput {
  id: string;
  orgId: string;
  pageId: string | null;
  file: File;
  /** The workspace cipher in an encrypted workspace; null otherwise. */
  cipher: DocCipher | null;
}

/** Queue an image. Resolves false when a wipe ran since `epoch`. */
export async function queueUpload(
  userId: string,
  input: QueueUploadInput,
  epoch: number = localWriteEpoch()
): Promise<boolean> {
  const plain = new Uint8Array(await input.file.arrayBuffer());
  const data = input.cipher ? await input.cipher.encrypt(plain) : plain;
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  await db.add('uploadOutbox', {
    id: input.id,
    orgId: input.orgId,
    pageId: input.pageId,
    name: input.file.name,
    type: input.file.type,
    data,
    encrypted: input.cipher !== null,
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
 * The image bytes of a queued entry, decrypted. Null when there is no such
 * entry (another person's image) or the workspace is locked.
 */
export async function loadUploadBlob(
  userId: string,
  id: string,
  cipherFor: CipherFor
): Promise<Blob | null> {
  const db = await openLocalDb(userId);
  const entry = await db.get('uploadOutbox', id);
  if (!entry) return null;
  let bytes = entry.data;
  if (entry.encrypted) {
    const cipher = await cipherFor(entry.orgId);
    if (!cipher) return null;
    bytes = await cipher.decrypt(bytes);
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

async function markUploaded(userId: string, id: string, url: string, epoch: number) {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const tx = db.transaction('uploadOutbox', 'readwrite');
  const entry = await tx.store.get(id);
  // Removed meanwhile (another tab swapped it): nothing to mark
  if (entry) await tx.store.put({ ...entry, url });
  await tx.done;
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
  cipherFor: CipherFor,
  epoch: number = localWriteEpoch()
): Promise<UploadReplayResult> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const run = () => replayUnlocked(userId, cipherFor, epoch);
  if (!locks) return run();
  return locks.request(`librediary:upload-outbox:${userId}`, run);
}

type UploadOutcome =
  { kind: 'stored'; url: string } | { kind: 'refused'; code: string } | { kind: 'stop' };

/** Send one queued image. A programmer error (not an ApiError) is thrown. */
async function uploadEntry(entry: UploadOutboxEntry, blob: Blob): Promise<UploadOutcome> {
  const file = new File([blob], entry.name, { type: entry.type });
  try {
    const { file: stored } = await filesService.uploadFile(
      entry.orgId,
      file,
      entry.pageId ? { pageId: entry.pageId } : undefined,
      undefined,
      entry.id
    );
    if (!stored.url) throw new Error(`Uploaded file ${stored.id} has no URL`);
    return { kind: 'stored', url: stored.url };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return PERMANENT_ERRORS.has(error.code)
      ? { kind: 'refused', code: error.code }
      : { kind: 'stop' };
  }
}

async function replayUnlocked(
  userId: string,
  cipherFor: CipherFor,
  epoch: number
): Promise<UploadReplayResult> {
  const result: UploadReplayResult = { uploaded: [], dropped: [], stopped: false };
  for (const entry of await listUploads(userId)) {
    if (entry.url) continue;
    if (!(await openLocalDbForWrite(userId, epoch))) {
      result.stopped = true;
      break;
    }
    const blob = await loadUploadBlob(userId, entry.id, cipherFor);
    if (!blob) {
      // The workspace is locked: the bytes cannot be read now
      result.stopped = true;
      break;
    }
    const outcome = await uploadEntry(entry, blob);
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
    await markUploaded(userId, entry.id, url, epoch);
    result.uploaded.push({ ...entry, url });
  }
  return result;
}
