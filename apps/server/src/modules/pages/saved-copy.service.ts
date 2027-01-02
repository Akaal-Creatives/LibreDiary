import { prisma } from '../../lib/prisma.js';
import { logger } from '../../lib/logger.js';
import type {
  ContentBackupFormat,
  ContentBackupKind,
  ContentBackupReason,
} from '../../generated/prisma/client.js';
import { decryptYjsState } from '../collaboration/yjs-encrypt.js';
import { assertReadableWorkspace } from '../../utils/content-format.js';
import { assertCanChange, checkPageAccess } from '../permissions/permissions.service.js';

/**
 * Saved copies (PageContentBackup rows) for the version history: a list and a read. Nothing here
 * changes a page or a copy. The browser restores a copy as an edit in the live document.
 */

export interface SavedCopySummary {
  id: string;
  kind: ContentBackupKind;
  reason: ContentBackupReason;
  payloadFormat: ContentBackupFormat;
  deviceLabel: string | null;
  createdAt: string;
  createdBy: { id: string; name: string | null } | null;
  /** Bytes of the stored payload. */
  size: number;
}

/** The forms the browser receives. YJS_LDYE never leaves the server: it is opened first. */
export type SavedCopyFormat = 'HTML_PLAIN' | 'HTML_ENVELOPE' | 'YJS_PLAIN' | 'YJS_CLIENT_ENCRYPTED';

export interface SavedCopyContent {
  format: SavedCopyFormat;
  /** Base64. */
  payload: string;
  /** The workspace key that sealed the payload, when a browser sealed it. */
  keyEpoch?: number;
}

/** Reasons of a copy that a browser held for itself: only its sender sees such a copy. */
const PRIVATE_DEVICE_REASONS: readonly ContentBackupReason[] = ['DEVICE_MERGE', 'OFFLINE_MERGE'];

/**
 * Whether a member sees a copy in the history. The one place that decides it.
 * A pending incoming copy belongs to the claim and settle flow, never to the history.
 */
export function isVisibleTo(
  row: {
    kind: ContentBackupKind;
    reason: ContentBackupReason;
    pending: boolean;
    createdById: string;
  },
  userId: string
): boolean {
  if (row.pending) return false;
  if (row.kind === 'DEVICE_COPY' && PRIVATE_DEVICE_REASONS.includes(row.reason)) {
    return row.createdById === userId;
  }
  return true;
}

/** The page must be in the workspace, out of the trash, and readable by the member. */
async function assertReadablePage(orgId: string, pageId: string, userId: string): Promise<void> {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId: orgId },
    select: { trashedAt: true },
  });
  if (!page) throw new Error('PAGE_NOT_FOUND');
  if (page.trashedAt) throw new Error('PAGE_IN_TRASH');
  const access = await checkPageAccess(userId, pageId, 'VIEW');
  if (!access.hasAccess) throw new Error('PAGE_NO_ACCESS');
}

/**
 * The saved copies of a page that the member may see, newest first, with no payload.
 * @throws PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_NO_ACCESS
 */
export async function listSavedCopies(
  orgId: string,
  pageId: string,
  userId: string
): Promise<SavedCopySummary[]> {
  await assertReadablePage(orgId, pageId, userId);
  const rows = await prisma.$queryRaw<
    {
      id: string;
      kind: ContentBackupKind;
      reason: ContentBackupReason;
      payloadFormat: ContentBackupFormat;
      pending: boolean;
      deviceLabel: string | null;
      createdAt: Date;
      createdById: string;
      createdByName: string | null;
      userExists: boolean;
      size: number;
    }[]
  >`
    SELECT b."id", b."kind", b."reason", b."payloadFormat", b."pending", b."deviceLabel",
      b."createdAt", b."createdById", u."name" AS "createdByName",
      (u."id" IS NOT NULL) AS "userExists", octet_length(b."payload")::int AS "size"
    FROM "PageContentBackup" b
    LEFT JOIN "User" u ON u."id" = b."createdById"
    WHERE b."pageId" = ${pageId} AND b."organizationId" = ${orgId}
    ORDER BY b."createdAt" DESC, b."id" DESC`;

  return rows
    .filter((row) => isVisibleTo(row, userId))
    .map((row) => ({
      id: row.id,
      kind: row.kind,
      reason: row.reason,
      payloadFormat: row.payloadFormat,
      deviceLabel: row.deviceLabel,
      createdAt: row.createdAt.toISOString(),
      createdBy: row.userExists ? { id: row.createdById, name: row.createdByName } : null,
      size: Number(row.size),
    }));
}

/**
 * The content of one saved copy. Copies are sent as stored, except YJS_LDYE: the server opens
 * its own encryption, and only for a member who can edit (as for the state of a version). A
 * readable Yjs state is not sent in a workspace with envelope documents.
 * @throws PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_NO_ACCESS, SAVED_COPY_NOT_FOUND, PAGE_READ_ONLY,
 *   SAVED_COPY_UNREADABLE, CONTENT_FORMAT_NOT_SUPPORTED
 */
export async function readSavedCopy(
  orgId: string,
  pageId: string,
  copyId: string,
  userId: string
): Promise<SavedCopyContent> {
  await assertReadablePage(orgId, pageId, userId);
  const row = await prisma.pageContentBackup.findFirst({
    where: { id: copyId, pageId, organizationId: orgId },
  });
  if (!row || !isVisibleTo(row, userId)) throw new Error('SAVED_COPY_NOT_FOUND');

  const stored = (format: SavedCopyFormat): SavedCopyContent => ({
    format,
    payload: Buffer.from(row.payload).toString('base64'),
  });
  switch (row.payloadFormat) {
    case 'HTML_PLAIN':
      return stored('HTML_PLAIN');
    case 'HTML_ENVELOPE':
    case 'YJS_CLIENT_ENCRYPTED':
      return { ...stored(row.payloadFormat), keyEpoch: row.keyEpoch };
    case 'YJS_PLAIN':
      await assertReadableWorkspace(orgId);
      return stored('YJS_PLAIN');
    case 'YJS_LDYE': {
      await assertCanChange(orgId, [pageId], userId);
      await assertReadableWorkspace(orgId);
      try {
        const opened = decryptYjsState(Buffer.from(row.payload), orgId);
        return { format: 'YJS_PLAIN', payload: opened.toString('base64') };
      } catch (error) {
        logger.warn(error, '[saved-copies] cannot open saved copy %s', copyId);
        throw new Error('SAVED_COPY_UNREADABLE', { cause: error });
      }
    }
    default: {
      const unknown: never = row.payloadFormat;
      throw new Error(`Unknown saved copy format ${String(unknown)}`);
    }
  }
}
