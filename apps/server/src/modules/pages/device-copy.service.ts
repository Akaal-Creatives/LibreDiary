import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/index.js';
import { checkKeyEpoch, holdKey } from '../../utils/key-epoch.js';
import { assertFitsWorkspace } from '../../utils/content-form.js';
import { assertCanChange, checkPageAccess } from '../permissions/permissions.service.js';

/**
 * A copy that a browser held for a page before the page was live, stored on the server before
 * the browser merges it into the live page. Nothing here changes the page: the row is a
 * backup, kept for the member who made it. In an encrypted workspace the browser seals the
 * copy first, so the server stores bytes it cannot read.
 */

export const DEVICE_COPY_FORMATS = [
  'YJS_PLAIN',
  'YJS_CLIENT_ENCRYPTED',
  'HTML_PLAIN',
  'HTML_ENVELOPE',
] as const;
export type DeviceCopyFormat = (typeof DEVICE_COPY_FORMATS)[number];

/** Why a browser keeps a copy: a held copy, offline edits, or the page before a restore. */
export const DEVICE_COPY_REASONS = ['DEVICE_MERGE', 'OFFLINE_MERGE', 'RESTORE'] as const;
export type DeviceCopyReason = (typeof DEVICE_COPY_REASONS)[number];

export interface DeviceCopyInput {
  orgId: string;
  pageId: string;
  userId: string;
  format: DeviceCopyFormat;
  /** Base64. */
  payload: string;
  /** Plain workspace: optional, and checked. Encrypted workspace: the keyed hash, required. */
  contentHash?: string;
  deviceLabel: string;
  /** The number of the workspace key that sealed the copy. */
  keyEpoch?: number;
  /** Absent: DEVICE_MERGE. */
  reason?: DeviceCopyReason;
}

export interface DeviceCopyResult {
  /** True when this request made the row. */
  created: boolean;
  /** The row of this member. Absent when the same content is held by another member's row. */
  id?: string;
  contentHash: string;
}

/** Whether a format holds Yjs bytes, and whether it needs the workspace to be encrypted. */
function formKind(format: DeviceCopyFormat): { yjs: boolean; sealed: boolean } {
  switch (format) {
    case 'YJS_PLAIN':
      return { yjs: true, sealed: false };
    case 'YJS_CLIENT_ENCRYPTED':
      return { yjs: true, sealed: true };
    case 'HTML_PLAIN':
      return { yjs: false, sealed: false };
    case 'HTML_ENVELOPE':
      return { yjs: false, sealed: true };
    default: {
      const unknown: never = format;
      throw new Error(`Unknown device copy format ${String(unknown)}`);
    }
  }
}

function decode(payload: string): Buffer {
  const bytes = Buffer.from(payload, 'base64');
  // Negative space: canonical base64 only, and never an empty copy
  if (bytes.byteLength === 0 || bytes.toString('base64') !== payload) {
    throw new Error('INVALID_COPY');
  }
  if (bytes.byteLength > env.DEVICE_COPY_MAX_BYTES) throw new Error('DEVICE_COPY_TOO_LARGE');
  return bytes;
}

// version byte + IV + at least one byte of ciphertext + GCM tag
const MIN_SEALED_BYTES = 1 + 12 + 1 + 16;

/** Whether the bytes are a Yjs update that applies on an empty document. */
function isPlainYjs(bytes: Uint8Array): boolean {
  try {
    assertYjsUpdate(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sealed Yjs bytes must look sealed: long enough for an envelope, and not readable Yjs. The
 * server cannot open them, but it can refuse plain state that was sent under a sealed name.
 */
function assertLooksSealed(bytes: Uint8Array): void {
  if (bytes.byteLength < MIN_SEALED_BYTES || isPlainYjs(bytes)) {
    throw new Error('CONTENT_NOT_ENCRYPTED');
  }
}

/** A Yjs update that applies whole on an empty document. */
function assertYjsUpdate(bytes: Uint8Array): void {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error('INVALID_COPY');
  } catch {
    throw new Error('INVALID_COPY');
  } finally {
    doc.destroy();
  }
}

/** The page must be live, and the member must be able to read it. Returns whether the workspace is encrypted. */
async function checkPage(input: DeviceCopyInput): Promise<boolean> {
  const { orgId, pageId, userId } = input;
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId: orgId },
    select: { syncState: true, trashedAt: true, organization: { select: { isEncrypted: true } } },
  });
  if (!page) throw new Error('PAGE_NOT_FOUND');
  // A member who can read the page may keep a copy of what they hold
  const access = await checkPageAccess(userId, pageId, 'VIEW');
  if (!access.hasAccess) throw new Error('PAGE_NO_ACCESS');
  if (page.trashedAt || page.syncState !== 'SYNCED') throw new Error('PAGE_NOT_SYNCED');
  // A copy before a restore is shown to every reader as the page that was replaced: only a
  // member who can change the page may make one
  if (input.reason === 'RESTORE') await assertCanChange(orgId, [pageId], userId);
  return page.organization.isEncrypted;
}

/**
 * The key of the copy. In an encrypted workspace the server cannot read the content, so the
 * browser's keyed hash is the key. In a plain one the server counts it, and a hash that the
 * browser sent must match.
 */
function hashOf(input: DeviceCopyInput, bytes: Buffer, yjs: boolean, encrypted: boolean): string {
  if (encrypted) {
    if (!input.contentHash) throw new Error('CONTENT_HASH_REQUIRED');
    if (yjs) assertLooksSealed(bytes);
    else assertFitsWorkspace(bytes.toString('utf8'), true);
    return input.contentHash;
  }
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  if (input.contentHash !== undefined && input.contentHash !== contentHash) {
    throw new Error('CONTENT_HASH_MISMATCH');
  }
  if (yjs) assertYjsUpdate(bytes);
  else assertFitsWorkspace(bytes.toString('utf8'), false);
  return contentHash;
}

/**
 * Store a device copy once per content. A repeat is answered as stored.
 * @throws PAGE_NOT_FOUND, PAGE_NO_ACCESS, PAGE_NOT_SYNCED, PAGE_READ_ONLY (reason RESTORE), INVALID_COPY, CONTENT_HASH_MISMATCH,
 *   CONTENT_HASH_REQUIRED, CONTENT_NOT_ENCRYPTED, CONTENT_FORM_MISMATCH, DEVICE_COPY_TOO_LARGE,
 *   TOO_MANY_DEVICE_COPIES, DEVICE_COPY_STORAGE_FULL
 */
export async function storeDeviceCopy(input: DeviceCopyInput): Promise<DeviceCopyResult> {
  const { orgId, pageId, userId, format } = input;
  const encrypted = await checkPage(input);
  const kind = formKind(format);
  // The form must be the form of the workspace: no plain copy in an encrypted workspace
  if (kind.sealed !== encrypted) {
    throw new Error(encrypted ? 'CONTENT_NOT_ENCRYPTED' : 'CONTENT_FORM_MISMATCH');
  }
  const bytes = decode(input.payload);
  const contentHash = hashOf(input, bytes, kind.yjs, encrypted);
  const keyEpoch = await checkKeyEpoch(orgId, input.keyEpoch);

  return prisma.$transaction(async (tx) => {
    await holdKey(tx, orgId, keyEpoch);
    // The row is held, so that two requests cannot both pass the count
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Page"
      WHERE "id" = ${pageId} AND "organizationId" = ${orgId}
        AND "syncState" = 'SYNCED' AND "trashedAt" IS NULL
      FOR UPDATE`;
    if (locked.length === 0) throw new Error('PAGE_NOT_SYNCED');

    const existing = await tx.pageContentBackup.findUnique({
      where: { pageId_kind_contentHash: { pageId, kind: 'DEVICE_COPY', contentHash } },
    });
    if (existing) {
      // The unique key has no member: another member's row is not shown to this one
      return {
        created: false,
        contentHash,
        ...(existing.createdById === userId && { id: existing.id }),
      };
    }
    const own = await tx.pageContentBackup.count({
      where: { pageId, kind: 'DEVICE_COPY', createdById: userId },
    });
    if (own >= env.DEVICE_COPY_MAX_PER_USER_PAGE) throw new Error('TOO_MANY_DEVICE_COPIES');
    // All the copies of this member in the workspace, so that no one fills the database
    const held = await tx.$queryRaw<{ total: bigint | null }[]>`
      SELECT COALESCE(SUM(octet_length("payload")), 0) AS total FROM "PageContentBackup"
      WHERE "organizationId" = ${orgId} AND "kind" = 'DEVICE_COPY' AND "createdById" = ${userId}`;
    const used = Number(held[0]?.total ?? 0);
    if (used + bytes.byteLength > env.DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER) {
      throw new Error('DEVICE_COPY_STORAGE_FULL');
    }

    const row = await tx.pageContentBackup.create({
      data: {
        organizationId: orgId,
        pageId,
        kind: 'DEVICE_COPY',
        reason: input.reason ?? 'DEVICE_MERGE',
        payloadFormat: format,
        payload: Buffer.from(bytes),
        contentHash,
        keyEpoch,
        pending: false,
        deviceLabel: input.deviceLabel,
        createdById: userId,
      },
    });
    return { created: true, id: row.id, contentHash };
  });
}
