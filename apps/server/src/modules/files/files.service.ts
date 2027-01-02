import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import { FILE_ENVELOPE_OVERHEAD, isBlockedUpload, isSealedFile } from '@librediary/shared/utils';
import type { FileLimits } from '@librediary/shared';
import { prisma } from '../../lib/prisma.js';
import { checkKeyEpoch, holdKey } from '../../utils/key-epoch.js';
import { env } from '../../config/index.js';
import { assertCanChange } from '../permissions/permissions.service.js';
import { contentPathOf, objectsOf, WITHOUT_OBJECT_PATHS } from './file-content.js';
import { getStorageProvider } from './storage/index.js';
import { logger } from '../../lib/logger.js';
import {
  claimIdempotencyKey,
  hashRequest,
  markIdempotencySucceeded,
  releaseIdempotencyKey,
  type IdempotencyTarget,
} from '../../utils/idempotency.js';
import type { Prisma, StorageType } from '../../generated/prisma/client.js';

export interface FileUploadData {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  size: number;
}

export interface FileUploadOptions {
  pageId?: string;
  /** The client encrypted the bytes (see file-envelope.ts in the shared package). */
  encrypted?: boolean;
  /** The number of the workspace key that sealed the bytes. */
  keyEpoch?: number;
  /** An owner or admin sends the workspace logo, which stays readable (D-8). */
  logo?: boolean;
}

export interface FileDownloadResult {
  buffer: Buffer;
  mimeType: string;
  filename: string;
  keyEpoch: number;
}

export interface FileListOptions {
  pageId?: string;
}

export interface StorageInfo {
  type: string;
  totalFiles: number;
  totalSize: number;
}

export interface StorageConnectionResult {
  success: boolean;
  message: string;
}

function generateStorageKey(orgId: string, originalName: string): string {
  const ext = path.extname(originalName);
  const uuid = randomUUID();
  return `${orgId}/${uuid}${ext}`;
}

function refuse(code: string): never {
  const error = new Error(code);
  error.name = code;
  throw error;
}

export function getUploadLimits(): FileLimits {
  return { maxFileSize: env.STORAGE_MAX_FILE_SIZE };
}

/**
 * An encrypted workspace takes sealed files only, and the logo: a readable image
 * that belongs to no page.
 */
async function assertMayStoreReadable(
  orgId: string,
  detectedType: string | undefined,
  options: FileUploadOptions
): Promise<void> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { isEncrypted: true },
  });
  if (!org) throw new Error(`Upload to organisation ${orgId}, which does not exist`);
  if (!org.isEncrypted) return;
  if (options.logo && !options.pageId && detectedType?.startsWith('image/')) return;
  refuse('FILE_NOT_ENCRYPTED');
}

interface CheckedUpload {
  mimeType: string;
  /** Undefined for a readable file. */
  keyEpoch: number | undefined;
}

/**
 * Checks size, type and encryption, but not the number of the key; returns the MIME type. For a
 * readable file that is the type detected from the content, for a sealed one the claimed type.
 */
async function checkUpload(
  orgId: string,
  data: FileUploadData,
  options: FileUploadOptions = {}
): Promise<string> {
  const allowance = options.encrypted ? FILE_ENVELOPE_OVERHEAD : 0;
  if (data.size > env.STORAGE_MAX_FILE_SIZE + allowance) refuse('FILE_TOO_LARGE');

  let mimeType = data.mimeType;
  if (options.encrypted) {
    if (!isSealedFile(data.buffer)) refuse('FILE_NOT_ENCRYPTED');
  } else {
    // For text-based files (e.g. .css, .json, .csv) file-type returns undefined,
    // so we fall back to the client-provided MIME type.
    const detected = await fileTypeFromBuffer(data.buffer);
    await assertMayStoreReadable(orgId, detected?.mime, options);
    mimeType = detected?.mime ?? data.mimeType;
  }

  // Block dangerous file types that could enable XSS or code execution
  if (isBlockedUpload(mimeType, data.originalName)) refuse('FILE_TYPE_NOT_ALLOWED');
  return mimeType;
}

/**
 * The number to store with a sealed file. Called after checkUpload: a file that no key makes
 * acceptable must not be sealed and sent again.
 * @throws KeyEpochError
 */
async function uploadKeyEpoch(orgId: string, options: FileUploadOptions = {}) {
  return options.encrypted ? checkKeyEpoch(orgId, options.keyEpoch) : undefined;
}

/**
 * A file attached to a page is part of it: the page must exist in the org and
 * the user must be able to edit it. Without the look-up a purged page fails
 * the File.pageId foreign key and the upload answers 500.
 */
async function assertMayAttach(orgId: string, userId: string, pageId?: string | null) {
  if (!pageId) return;
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId: orgId },
    select: { id: true },
  });
  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }
  await assertCanChange(orgId, [pageId], userId);
}

/** Writes the bytes to storage; returns the data of the File row to create. */
async function storeUpload(
  orgId: string,
  userId: string,
  data: FileUploadData,
  { mimeType, keyEpoch }: CheckedUpload,
  options?: FileUploadOptions
) {
  const provider = getStorageProvider();
  const key = generateStorageKey(orgId, data.originalName);
  const storagePath = await provider.upload(key, data.buffer, mimeType);
  const url = await provider.getUrl(storagePath);

  return {
    organizationId: orgId,
    pageId: options?.pageId ?? null,
    name: path.basename(key),
    originalName: data.originalName,
    mimeType,
    size: data.size,
    storageType: env.STORAGE_TYPE as StorageType,
    storagePath,
    url,
    encrypted: options?.encrypted ?? false,
    ...(keyEpoch !== undefined && { keyEpoch }),
    uploadedById: userId,
  };
}

/** @throws KeyEpochError when the workspace got another key while the bytes were stored */
async function createFile(
  tx: Prisma.TransactionClient,
  data: Awaited<ReturnType<typeof storeUpload>>
) {
  try {
    if (data.keyEpoch !== undefined) await holdKey(tx, data.organizationId, data.keyEpoch);
  } catch (error) {
    // No row names the bytes: nothing would ever delete them
    await getStorageProvider().delete(data.storagePath);
    throw error;
  }
  return tx.file.create({ data, omit: WITHOUT_OBJECT_PATHS });
}

export async function uploadFile(
  orgId: string,
  userId: string,
  data: FileUploadData,
  options?: FileUploadOptions
) {
  await assertMayAttach(orgId, userId, options?.pageId);
  const mimeType = await checkUpload(orgId, data, options);
  const checked = { mimeType, keyEpoch: await uploadKeyEpoch(orgId, options) };
  const fileData = await storeUpload(orgId, userId, data, checked, options);
  return prisma.$transaction((tx) => createFile(tx, fileData));
}

export interface UploadOnceResult {
  status: number;
  body: unknown;
}

/**
 * Upload with an Idempotency-Key (an image queued offline): a retry returns
 * the first response and stores no second file. The same key with other
 * content is refused.
 */
export async function uploadFileOnce(
  orgId: string,
  userId: string,
  data: FileUploadData,
  idempotencyKey: string,
  options?: FileUploadOptions
): Promise<UploadOnceResult> {
  await assertMayAttach(orgId, userId, options?.pageId);
  const mimeType = await checkUpload(orgId, data, options);
  const target: IdempotencyTarget = {
    organizationId: orgId,
    scope: `file-upload:${userId}`,
    key: idempotencyKey,
  };
  const claim = await claimIdempotencyKey(
    target,
    hashRequest(data.buffer, data.originalName, options?.pageId ?? '')
  );
  switch (claim.outcome) {
    case 'run':
      break;
    case 'replay':
      return { status: claim.status, body: claim.body };
    case 'in_progress':
      throw new Error('FILE_UPLOAD_IN_PROGRESS');
    case 'mismatch':
      throw new Error('IDEMPOTENCY_KEY_REUSED');
    default: {
      const never: never = claim;
      throw new Error(`Unknown idempotency outcome: ${JSON.stringify(never)}`);
    }
  }

  try {
    // After the claim: a file that was stored before the key changed gets its first answer
    // again, so that a browser that lost the answer does not store it a second time
    const checked = { mimeType, keyEpoch: await uploadKeyEpoch(orgId, options) };
    const fileData = await storeUpload(orgId, userId, data, checked, options);
    const file = await prisma.$transaction(async (tx) => {
      const created = await createFile(tx, fileData);
      await markIdempotencySucceeded(tx, target, 201, { file: created });
      return created;
    });
    return { status: 201, body: { file } };
  } catch (error) {
    await releaseIdempotencyKey(target).catch((err: unknown) => {
      logger.error({ err, orgId }, 'Failed to release a file upload idempotency key');
    });
    throw error;
  }
}

export async function getFile(orgId: string, fileId: string) {
  const file = await prisma.file.findFirst({
    where: { id: fileId, organizationId: orgId },
    omit: WITHOUT_OBJECT_PATHS,
  });
  return file ?? refuse('FILE_NOT_FOUND');
}

export async function downloadFile(orgId: string, fileId: string): Promise<FileDownloadResult> {
  const file = await prisma.file.findFirst({ where: { id: fileId, organizationId: orgId } });
  if (!file) refuse('FILE_NOT_FOUND');
  const provider = getStorageProvider();
  const buffer = await provider.download(contentPathOf(file));

  return {
    buffer,
    mimeType: file.mimeType,
    filename: file.originalName,
    keyEpoch: file.keyEpoch,
  };
}

export async function listFiles(orgId: string, options?: FileListOptions) {
  const where: { organizationId: string; pageId?: string } = { organizationId: orgId };
  if (options?.pageId) {
    where.pageId = options.pageId;
  }

  return prisma.file.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    omit: WITHOUT_OBJECT_PATHS,
  });
}

export async function deleteFile(orgId: string, fileId: string, userId: string): Promise<void> {
  const file = await prisma.file.findFirst({
    where: { id: fileId, organizationId: orgId },
  });

  if (!file) {
    const error = new Error('FILE_NOT_FOUND');
    error.name = 'FILE_NOT_FOUND';
    throw error;
  }

  await assertMayAttach(orgId, userId, file.pageId);

  const provider = getStorageProvider();
  await prisma.$transaction(async (tx) => {
    // The row as it is now: the upgrade can move the bytes to another object at this moment
    const deleted = await tx.file.delete({ where: { id: fileId } });
    for (const object of objectsOf(deleted)) await provider.delete(object);
  });
}

export async function getStorageInfo(): Promise<StorageInfo> {
  const [totalFiles, aggregation] = await Promise.all([
    prisma.file.count(),
    prisma.file.aggregate({ _sum: { size: true } }),
  ]);

  return {
    type: env.STORAGE_TYPE,
    totalFiles,
    totalSize: aggregation._sum.size ?? 0,
  };
}

export async function testStorageConnection(): Promise<StorageConnectionResult> {
  const provider = getStorageProvider();
  return provider.testConnection();
}
