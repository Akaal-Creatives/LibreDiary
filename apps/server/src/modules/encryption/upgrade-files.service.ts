/**
 * The files in the upgrade to content format 2. The browser reads the bytes, seals them with the
 * present key and sends them back.
 *
 * The new bytes go to a new object. One transaction then moves the file to it, with the number of
 * its key, so there is no moment in which the number names a key that the bytes do not have. The
 * old object goes after the commit. Until it is gone, replacedPath names it and the file counts as
 * not converted.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { FILE_ENVELOPE_OVERHEAD, isSealedFile } from '@librediary/shared/utils';
import { env } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import type { File, Prisma } from '../../generated/prisma/client.js';
import { FIRST_KEY_EPOCH, KeyEpochError } from '../../utils/key-epoch.js';
import { contentPathOf } from '../files/file-content.js';
import { getStorageProvider } from '../files/storage/index.js';
import { forgetUnopened, listItems, lockRunningUpgrade } from './upgrade-convert.service.js';
import { listUnconverted, type UnconvertedItem } from './upgrade-items.js';
import { assertUpgradeOn } from './upgrade.service.js';

export interface FileToConvert {
  bytes: Buffer;
  /** The number of the key that sealed the bytes, if they are sealed. */
  keyEpoch: number;
}

export interface ConvertedFile {
  bytes: Buffer;
  /** SHA-256 of the bytes that the browser read, in hex. */
  sourceDigest: string;
  keyEpoch?: number;
}

/**
 * Delete the objects that a conversion replaced.
 * @throws STORAGE_FAILED
 */
export async function clearReplacedFiles(organizationId: string, fileId?: string): Promise<void> {
  const files = await prisma.file.findMany({
    where: { organizationId, replacedPath: { not: null }, ...(fileId && { id: fileId }) },
    select: { id: true, storagePath: true, contentPath: true, replacedPath: true },
  });
  const provider = getStorageProvider();
  for (const file of files) {
    const { id, replacedPath } = file;
    if (!replacedPath || replacedPath === contentPathOf(file)) {
      throw new Error(`Invariant broken: file ${id} would lose its present bytes`);
    }
    try {
      await provider.delete(replacedPath);
    } catch (error) {
      throw new Error('STORAGE_FAILED', { cause: error });
    }
    await prisma.file.updateMany({ where: { id, replacedPath }, data: { replacedPath: null } });
  }
}

/**
 * The next files that are not converted. An old object that could not be deleted is tried again.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING
 */
export async function listFileItems(
  organizationId: string,
  userId: string,
  afterId?: string
): Promise<UnconvertedItem[]> {
  assertUpgradeOn();
  if (afterId === undefined) {
    await clearReplacedFiles(organizationId).catch((error: unknown) => {
      // The files stay in the list, so the admin sees that the work is not finished
      logger.error(error, '[upgrade] could not delete the old files of %s', organizationId);
    });
  }
  return listItems(organizationId, userId, 'FILE', afterId);
}

/** @throws ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED */
export async function findUnconverted(
  tx: Prisma.TransactionClient,
  organizationId: string,
  id: string
): Promise<File> {
  const file = await tx.file.findFirst({ where: { id, organizationId } });
  if (!file) throw new Error('ITEM_NOT_FOUND');
  const [open] = await listUnconverted(organizationId, 'FILE', { limit: 1, id }, tx);
  if (!open) throw new Error('ITEM_ALREADY_CONVERTED');
  return file;
}

/** @throws ITEM_CONTENT_MISSING, STORAGE_FAILED */
async function readBytes(file: File): Promise<Buffer> {
  const provider = getStorageProvider();
  const key = contentPathOf(file);
  let exists: boolean;
  try {
    exists = await provider.exists(key);
    if (exists) return await provider.download(key);
  } catch (error) {
    throw new Error('STORAGE_FAILED', { cause: error });
  }
  throw new Error('ITEM_CONTENT_MISSING');
}

/** The file with its bytes. An old object that is still there goes first. */
export async function openFile(organizationId: string, userId: string, id: string) {
  await clearReplacedFiles(organizationId, id);
  const file = await prisma.$transaction(async (tx) => {
    await lockRunningUpgrade(tx, organizationId, userId);
    return findUnconverted(tx, organizationId, id);
  });
  return { file, bytes: await readBytes(file) };
}

/**
 * The stored bytes of one file, for the browser to convert.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED,
 *   ITEM_CONTENT_MISSING, STORAGE_FAILED
 */
export async function readFileItem(
  organizationId: string,
  userId: string,
  id: string
): Promise<FileToConvert> {
  assertUpgradeOn();
  const { file, bytes } = await openFile(organizationId, userId, id);
  return { bytes, keyEpoch: file.keyEpoch };
}

/**
 * Delete the new object of a submit that failed. An error can hide a commit that went through, so
 * the row decides: an object that it names is the only copy of the file.
 */
async function dropNewObject(fileId: string, newPath: string): Promise<void> {
  try {
    const row = await prisma.file.findUnique({
      where: { id: fileId },
      select: { contentPath: true },
    });
    if (row?.contentPath === newPath) return;
    await getStorageProvider().delete(newPath);
  } catch (error) {
    logger.error(error, '[upgrade] left the unused object %s in the storage', newPath);
  }
}

/**
 * Store the bytes that the browser sealed with the present key, in place of the old ones.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, KeyEpochError, ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED,
 *   ITEM_CHANGED, ITEM_REFUSED, ITEM_TOO_LARGE, ITEM_CONTENT_MISSING, STORAGE_FAILED
 */
export async function submitFileItem(
  organizationId: string,
  userId: string,
  id: string,
  { bytes, sourceDigest, keyEpoch: usedEpoch = FIRST_KEY_EPOCH }: ConvertedFile
): Promise<void> {
  assertUpgradeOn();
  if (!isSealedFile(bytes)) throw new Error('ITEM_REFUSED', { cause: 'readable bytes' });
  if (bytes.byteLength > env.STORAGE_MAX_FILE_SIZE + FILE_ENVELOPE_OVERHEAD) {
    throw new Error('ITEM_TOO_LARGE');
  }

  const source = await openFile(organizationId, userId, id);
  // The old bytes go for good. A browser that read only a part of them must not replace them
  if (createHash('sha256').update(source.bytes).digest('hex') !== sourceDigest) {
    throw new Error('ITEM_CHANGED');
  }
  const oldPath = contentPathOf(source.file);
  const newKey = `${organizationId}/${randomUUID()}${path.extname(oldPath)}`;
  let newPath: string;
  try {
    newPath = await getStorageProvider().upload(newKey, bytes, source.file.mimeType);
  } catch (error) {
    await dropNewObject(id, newKey);
    throw new Error('STORAGE_FAILED', { cause: error });
  }

  try {
    await prisma.$transaction(async (tx) => {
      const keyEpoch = await lockRunningUpgrade(tx, organizationId, userId);
      if (usedEpoch !== keyEpoch) throw new KeyEpochError(keyEpoch);
      await tx.$queryRaw`SELECT "id" FROM "File" WHERE "id" = ${id} FOR UPDATE`;
      const file = await findUnconverted(tx, organizationId, id);
      if (contentPathOf(file) !== oldPath || file.replacedPath) throw new Error('ITEM_CHANGED');
      await tx.file.update({
        where: { id },
        data: {
          contentPath: newPath,
          replacedPath: oldPath,
          encrypted: true,
          keyEpoch,
          size: bytes.byteLength,
        },
      });
      await forgetUnopened(tx, organizationId, 'FILE', id);
    });
  } catch (error) {
    await dropNewObject(id, newPath);
    throw error;
  }

  try {
    await clearReplacedFiles(organizationId, id);
  } catch (error) {
    // The new bytes are stored. The list names the file until the old ones are gone
    logger.error(error, '[upgrade] could not delete the old object of file %s', id);
  }
}
