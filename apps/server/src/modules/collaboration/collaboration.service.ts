import type { PageSyncState } from '@librediary/shared';
import { CONTENT_FORMAT_ENVELOPE, CONTENT_FORMAT_READABLE } from '@librediary/shared/utils';
import { prisma } from '../../lib/prisma.js';
import { canEditPage } from '../permissions/permissions.service.js';

/**
 * Result type for page access validation
 */
export interface PageAccessResult {
  hasAccess: boolean;
  organizationId: string | null;
  pageId: string;
  /** The user may read the document but not change it. */
  readOnly: boolean;
  /** Null when the user has no access. */
  syncState: PageSyncState | null;
  yjsLineage: string | null;
  /** The contentFormat of the workspace. Null when the user has no access. */
  contentFormat: number | null;
  /** The keyEpoch of the workspace. Null when the user has no access. */
  keyEpoch: number | null;
  /** The workspace has format 2, and the page still holds a state of format 1 or of an old key. */
  unconverted: boolean;
}

/**
 * Page info result type
 */
export interface PageInfo {
  id: string;
  title: string;
  organizationId: string;
}

export type ContentFormat = typeof CONTENT_FORMAT_READABLE | typeof CONTENT_FORMAT_ENVELOPE;

/** A page and its Yjs history. */
export interface SyncedPageRef {
  organizationId: string;
  pageId: string;
  lineage: string;
}

/** The page, the Yjs history and the format that a collaboration document names. */
export interface SyncTarget extends SyncedPageRef {
  format: ContentFormat;
  /** The workspace key that seals the entries. Format 1 has none: the number says nothing. */
  keyEpoch: number;
}

/** A page that has no Yjs state yet. Its yjsFormat says nothing. */
const NO_STATE = [{ yjsState: null }, { yjsState: new Uint8Array(0) }];

/** The pages whose state may be read and written under a name of this format. */
function stateOfFormat(format: ContentFormat, keyEpoch: number) {
  switch (format) {
    case CONTENT_FORMAT_READABLE:
      return { yjsFormat: CONTENT_FORMAT_READABLE };
    case CONTENT_FORMAT_ENVELOPE:
      // Entries of two keys in one document: no member could open all of them
      return {
        OR: [{ yjsFormat: CONTENT_FORMAT_ENVELOPE, yjsKeyEpoch: keyEpoch }, ...NO_STATE],
      };
    default: {
      const unknown: never = format;
      throw new Error(`Unknown content format ${String(unknown)}`);
    }
  }
}

/**
 * The only rows whose Yjs state may be read or written. It is part of each
 * query, so that a page that stops being SYNCED, or a page or workspace that changes
 * its format, cannot be stored in between.
 */
function syncedPage({ organizationId, pageId, lineage, format, keyEpoch }: SyncTarget) {
  return {
    id: pageId,
    organizationId,
    trashedAt: null,
    syncState: 'SYNCED' as const,
    yjsLineage: lineage,
    organization: {
      contentFormat: format,
      ...(format === CONTENT_FORMAT_ENVELOPE && { keyEpoch }),
    },
    ...stateOfFormat(format, keyEpoch),
  };
}

/**
 * The pages that take the state of an open document. While the workspace is upgraded, a page
 * that is not converted yet also takes the last state of a document that was open at the start:
 * without it, the edits that were only in memory would be lost. Nothing is loaded that way.
 */
function storablePage(target: SyncTarget) {
  const present = syncedPage(target);
  if (target.format !== CONTENT_FORMAT_READABLE) return present;
  const { organization, ...page } = present;
  const upgrading = { contentUpgradeStartedAt: { not: null }, contentUpgradedAt: null };
  return { ...page, organization: { OR: [organization, upgrading] } };
}

/**
 * Load Yjs document state for a page
 * Used by Hocuspocus onLoadDocument hook
 * @throws PAGE_NOT_SYNCED when the page may not sync under this lineage
 */
export async function loadDocument(target: SyncTarget): Promise<Buffer | null> {
  const page = await prisma.page.findFirst({
    where: syncedPage(target),
    select: { yjsState: true },
  });

  if (!page) {
    throw new Error('PAGE_NOT_SYNCED');
  }

  // No bytes: the page has no envelope document yet
  if (target.format === CONTENT_FORMAT_ENVELOPE && !page.yjsState?.byteLength) return null;
  return page.yjsState as Buffer | null;
}

/**
 * Store Yjs document state for a page
 * Used by Hocuspocus onStoreDocument hook
 * @returns false when nothing was stored: the page may no longer sync
 */
export async function storeDocument(
  target: SyncTarget,
  yjsState: Buffer,
  userId: string
): Promise<boolean> {
  const { count } = await prisma.page.updateMany({
    where: storablePage(target),
    data: {
      yjsState: yjsState as unknown as Uint8Array<ArrayBuffer>,
      updatedById: userId,
      ...(target.format === CONTENT_FORMAT_ENVELOPE && {
        yjsFormat: CONTENT_FORMAT_ENVELOPE,
        yjsKeyEpoch: target.keyEpoch,
      }),
    },
  });

  return count > 0;
}

/** Whether the page holds a state that is not an envelope document under the present key. */
async function holdsUnconvertedState(pageId: string, keyEpoch: number): Promise<boolean> {
  const count = await prisma.page.count({
    where: {
      id: pageId,
      OR: [{ yjsFormat: CONTENT_FORMAT_READABLE }, { yjsKeyEpoch: { not: keyEpoch } }],
      NOT: { OR: NO_STATE },
    },
  });
  return count > 0;
}

/**
 * Validate if a user has access to a page
 * Used by Hocuspocus onAuthenticate hook
 */
export async function validatePageAccess(
  pageId: string,
  userId: string
): Promise<PageAccessResult> {
  const page = await prisma.page.findFirst({
    where: { id: pageId },
    select: {
      organizationId: true,
      trashedAt: true,
      syncState: true,
      yjsLineage: true,
      organization: { select: { contentFormat: true, keyEpoch: true } },
    },
  });

  const denied: PageAccessResult = {
    hasAccess: false,
    organizationId: page?.organizationId ?? null,
    pageId,
    readOnly: true,
    syncState: null,
    yjsLineage: null,
    contentFormat: null,
    keyEpoch: null,
    unconverted: false,
  };

  if (!page || page.trashedAt) {
    return denied;
  }

  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: page.organizationId,
        userId,
      },
    },
  });

  if (!membership) {
    return denied;
  }

  const { contentFormat, keyEpoch } = page.organization;
  return {
    hasAccess: true,
    organizationId: page.organizationId,
    pageId,
    readOnly: !(await canEditPage(pageId, userId)),
    syncState: page.syncState,
    yjsLineage: page.yjsLineage,
    contentFormat,
    keyEpoch,
    unconverted:
      contentFormat === CONTENT_FORMAT_ENVELOPE && (await holdsUnconvertedState(pageId, keyEpoch)),
  };
}

/**
 * Get basic page info for collaboration context
 */
export async function getPageInfo(pageId: string): Promise<PageInfo | null> {
  const page = await prisma.page.findFirst({
    where: { id: pageId },
    select: {
      id: true,
      title: true,
      organizationId: true,
    },
  });

  if (!page) {
    return null;
  }

  return {
    id: page.id,
    title: page.title,
    organizationId: page.organizationId,
  };
}
