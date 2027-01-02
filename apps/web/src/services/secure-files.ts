/**
 * The one way in and out for uploaded files.
 *
 * In an encrypted workspace the browser encrypts each file before it leaves the device and
 * decrypts it for display. A locked workspace sends nothing. In a plain workspace a file goes
 * and comes as it is. No other module may call filesService.uploadFile (a test checks this).
 *
 * Decrypted files stay in memory only, and only until a lock or a sign-out.
 */

import type { FileInfo } from '@librediary/shared';
import { isBlockedUpload, isSealedFile } from '@librediary/shared/utils';
import { onKeysCleared, useEncryption } from '@/composables/useEncryption';
import { useToast } from '@/composables/useToast';
import {
  mayHoldSealedFiles,
  sealAndSend,
  WorkspaceLockedError,
  workspaceKeyOf,
  workspaceKeyState,
} from '@/composables/useWorkspaceCipher';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/stores/auth';
import { parseUploadUrl } from '@/utils/uploadUrl';
import { ApiError, type UploadProgressCallback } from './api';
import { filesService, type StoredFile, type UploadFields } from './files.service';
import { onLocalWipe } from './local-db';
import type { WorkspaceKey } from './workspace-key';

/** The bytes are encrypted, but not with the key of this workspace, or they are damaged. */
export class FileUnreadableError extends Error {
  constructor() {
    super('The file does not open with the key of this workspace');
    this.name = 'FileUnreadableError';
  }
}

// ===========================================
// UPLOAD
// ===========================================

/** Bytes that are ready to send to an encrypted workspace. */
export interface SealedUpload {
  bytes: Uint8Array;
  /** The type read from the plain bytes, else the one that the browser gave. */
  type: string;
  /** The number of the workspace key that sealed them. */
  keyEpoch: number;
}

async function detectType(bytes: Uint8Array): Promise<string | undefined> {
  // Only encrypted workspaces need it, so it is not in the main bundle
  const { fileTypeFromBuffer } = await import('file-type');
  return (await fileTypeFromBuffer(bytes))?.mime;
}

/**
 * Check the type of a file, which the server cannot do later, and encrypt the file.
 * @throws ApiError FILE_TYPE_NOT_ALLOWED, the code that the server gives in a plain workspace
 */
export async function sealForUpload(
  orgId: string,
  file: { name: string; type: string; bytes: Uint8Array },
  key: WorkspaceKey
): Promise<SealedUpload> {
  const type = (await detectType(file.bytes)) ?? file.type;
  if (isBlockedUpload(type, file.name)) {
    throw new ApiError('FILE_TYPE_NOT_ALLOWED', 'This file type is not allowed');
  }
  const { sealed, keyEpoch } = await useEncryption().sealFile(file.bytes, key, orgId);
  return { bytes: sealed, type, keyEpoch };
}

let uploadLimit: number | null = null;

/** Forget the limit of the server. For tests. */
export function resetUploadLimit(): void {
  uploadLimit = null;
}

/** Refuse a file that is too large before the work of the encryption. */
async function assertWithinLimit(orgId: string, size: number): Promise<void> {
  if (uploadLimit === null) {
    try {
      uploadLimit = (await filesService.getLimits(orgId)).limits.maxFileSize;
    } catch (error) {
      if (!(error instanceof ApiError) || error.code === 'NETWORK_ERROR') throw error;
      // The server checks the size as well, so the upload can go on
      console.warn('The upload limit is not known:', error);
      return;
    }
  }
  if (size > uploadLimit) throw new ApiError('FILE_TOO_LARGE', 'The file is too large');
}

/** Send bytes that sealForUpload() made. A retry with the same key must send the same bytes. */
export async function uploadSealedFile(
  orgId: string,
  name: string,
  sealed: SealedUpload,
  options: { pageId?: string } = {},
  onProgress?: UploadProgressCallback,
  idempotencyKey?: string
): Promise<{ file: FileInfo }> {
  if (!isSealedFile(sealed.bytes)) throw new Error('Refusing to send a file that is not encrypted');
  const file = new File([sealed.bytes as BlobPart], name, { type: sealed.type });
  const fields: UploadFields = {
    ...options,
    encrypted: true,
    keyEpoch: sealed.keyEpoch,
  };
  return filesService.uploadFile(orgId, file, fields, onProgress, idempotencyKey);
}

/** The server takes no readable file: the workspace is encrypted, and this tab knows it now. */
export class WorkspaceEncryptedError extends Error {
  constructor() {
    super('The workspace is encrypted now');
    this.name = 'WorkspaceEncryptedError';
  }
}

/**
 * Send a file as it is to a workspace that is not encrypted.
 * @throws WorkspaceEncryptedError when it is encrypted after all. The caller must ask for the
 *   state of the workspace again, and never send the readable bytes a second time.
 */
export async function uploadReadableFile(
  orgId: string,
  file: File,
  options: { pageId?: string } = {},
  onProgress?: UploadProgressCallback,
  idempotencyKey?: string
): Promise<{ file: FileInfo }> {
  if ((await workspaceKeyState(orgId)).kind !== 'plain') throw new WorkspaceEncryptedError();
  try {
    return await filesService.uploadFile(orgId, file, options, onProgress, idempotencyKey);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'FILE_NOT_ENCRYPTED') throw error;
    await useAuthStore().learnEncrypted(orgId);
    useToast().info(i18n.global.t('secureFiles.nowEncrypted'));
    throw new WorkspaceEncryptedError();
  }
}

/**
 * Upload a file: encrypted in an encrypted workspace, as it is in a plain one.
 * The workspace logo is never encrypted: people who hold no key see it too.
 * @throws WorkspaceLockedError before any request, when the workspace is locked or not known.
 *   Else as sealAndSend()
 */
export async function uploadWorkspaceFile(
  orgId: string,
  file: File,
  options: { pageId?: string; purpose?: 'logo' } = {},
  onProgress?: UploadProgressCallback
): Promise<{ file: FileInfo }> {
  if (options.purpose === 'logo') {
    return filesService.uploadFile(orgId, file, options, onProgress);
  }
  const state = await workspaceKeyState(orgId);
  switch (state.kind) {
    case 'locked':
      throw new WorkspaceLockedError();
    case 'plain':
      try {
        return await uploadReadableFile(orgId, file, options, onProgress);
      } catch (error) {
        if (!(error instanceof WorkspaceEncryptedError)) throw error;
        // The state is not 'plain' any more, so this encrypts the file or refuses it
        return uploadWorkspaceFile(orgId, file, options, onProgress);
      }
    case 'key': {
      await assertWithinLimit(orgId, file.size);
      const bytes = new Uint8Array(await file.arrayBuffer());
      return sealAndSend(
        orgId,
        (key) => sealForUpload(orgId, { name: file.name, type: file.type, bytes }, key),
        (sealed) => uploadSealedFile(orgId, file.name, sealed, options, onProgress)
      );
    }
    default: {
      const unknown: never = state;
      throw new Error(`Unknown workspace state: ${JSON.stringify(unknown)}`);
    }
  }
}

// ===========================================
// CACHE
// ===========================================

const CACHE_LIMIT_BYTES = 64 * 1024 * 1024;

/** Opened files by workspace and source; the first is the one used longest ago. */
const cache = new Map<string, Blob>();
let cacheBytes = 0;
/** Counts the clears, so that a file opened before a lock does not come back after it. */
let cacheAge = 0;

export function clearFileCache(): void {
  cache.clear();
  cacheBytes = 0;
  cacheAge++;
}

function readCache(id: string): Blob | undefined {
  const blob = cache.get(id);
  if (blob) {
    cache.delete(id);
    cache.set(id, blob);
  }
  return blob;
}

function writeCache(id: string, blob: Blob): void {
  if (blob.size > CACHE_LIMIT_BYTES || cache.has(id)) return;
  cache.set(id, blob);
  cacheBytes += blob.size;
  for (const [oldest, old] of cache) {
    if (cacheBytes <= CACHE_LIMIT_BYTES) break;
    cache.delete(oldest);
    cacheBytes -= old.size;
  }
}

onLocalWipe(clearFileCache);
onKeysCleared(clearFileCache);

// ===========================================
// OPEN
// ===========================================

/** A file by its id, or by the path of its upload URL (parseUploadUrl). */
export type FileSource = { fileId: string } | { path: string };

export interface SecuredUpload {
  orgId: string;
  path: string;
}

/**
 * The upload behind an image URL, when its workspace is or was encrypted: the URL may then
 * give bytes that this module must open. Null for every other URL, and for a workspace that
 * the reader is not in (a public page).
 */
export function securedUpload(src: string | null): SecuredUpload | null {
  const upload = parseUploadUrl(src);
  if (!upload || !mayHoldSealedFiles(upload.orgId)) return null;
  const isMember = useAuthStore().organizations.some(({ id }) => id === upload.orgId);
  return isMember ? upload : null;
}

/** The first byte of the form that cell files had before files got keys of their own. */
const OLD_ENVELOPE_VERSION = 1;
const OLD_ENVELOPE_OVERHEAD = 1 + 12 + 16;

function isOldEnvelope(bytes: Uint8Array): boolean {
  return bytes[0] === OLD_ENVELOPE_VERSION && bytes.length >= OLD_ENVELOPE_OVERHEAD;
}

/**
 * The bytes say if they are encrypted. A file from before the workspace was encrypted is
 * readable and stays as it is, also while the workspace is locked. The number says which key
 * opens the others.
 */
async function openBytes(orgId: string, bytes: Uint8Array, keyEpoch: number): Promise<Uint8Array> {
  const sealed = isSealedFile(bytes);
  if (!sealed && !isOldEnvelope(bytes)) return bytes;
  const key = (await workspaceKeyOf(orgId, keyEpoch))?.key;
  if (!key) throw new WorkspaceLockedError();
  const encryption = useEncryption();
  try {
    return sealed
      ? await encryption.openFile(bytes, key, orgId)
      : await encryption.decryptBinary(bytes, key);
  } catch {
    // Another key, another workspace or damaged bytes: the reader learns no more than that
    throw new FileUnreadableError();
  }
}

/**
 * A blob URL belongs to the origin of the app, so a file that says it is a web page could run
 * in it. Only types that the browser draws are given on; the claimed type is not.
 */
async function displayType(bytes: Uint8Array): Promise<string> {
  const type = await detectType(bytes);
  const safe =
    type === 'application/pdf' || (type?.startsWith('image/') && type !== 'image/svg+xml');
  return type && safe ? type : 'application/octet-stream';
}

function download(orgId: string, source: FileSource): Promise<StoredFile> {
  return 'fileId' in source
    ? filesService.downloadFile(orgId, source.fileId)
    : filesService.downloadUpload(source.path);
}

/**
 * Read a file through a route that checks the member, and decrypt it if it is encrypted.
 * @throws FileDownloadError when the server does not give the file
 * @throws WorkspaceLockedError when the file is encrypted and this tab has no key
 * @throws FileUnreadableError when the key does not open it
 */
export async function openWorkspaceFile(orgId: string, source: FileSource): Promise<Blob> {
  if (!mayHoldSealedFiles(orgId)) return (await download(orgId, source)).blob;

  const id = `${orgId}|${'fileId' in source ? source.fileId : source.path}`;
  const cached = readCache(id);
  if (cached) return cached;

  const age = cacheAge;
  const stored = await download(orgId, source);
  const bytes = await openBytes(
    orgId,
    new Uint8Array(await stored.blob.arrayBuffer()),
    stored.keyEpoch
  );
  const blob = new Blob([bytes as BlobPart], { type: await displayType(bytes) });
  // Locked or signed out meanwhile: what was opened must not show
  if (age !== cacheAge) throw new WorkspaceLockedError();
  writeCache(id, blob);
  return blob;
}
