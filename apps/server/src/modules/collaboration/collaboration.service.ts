import type { PageSyncState } from '@librediary/shared';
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
}

/**
 * Page info result type
 */
export interface PageInfo {
  id: string;
  title: string;
  organizationId: string;
}

/** The page and the Yjs history that a collaboration document names. */
export interface SyncTarget {
  organizationId: string;
  pageId: string;
  lineage: string;
}

/**
 * The only rows whose Yjs state may be read or written. It is part of each
 * query, so that a page that stops being SYNCED cannot be stored in between.
 */
function syncedPage({ organizationId, pageId, lineage }: SyncTarget) {
  return {
    id: pageId,
    organizationId,
    trashedAt: null,
    syncState: 'SYNCED' as const,
    yjsLineage: lineage,
  };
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
    where: syncedPage(target),
    data: {
      yjsState: yjsState as unknown as Uint8Array<ArrayBuffer>,
      updatedById: userId,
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
    },
  });

  const denied: PageAccessResult = {
    hasAccess: false,
    organizationId: page?.organizationId ?? null,
    pageId,
    readOnly: true,
    syncState: null,
    yjsLineage: null,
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

  return {
    hasAccess: true,
    organizationId: page.organizationId,
    pageId,
    readOnly: !(await canEditPage(pageId, userId)),
    syncState: page.syncState,
    yjsLineage: page.yjsLineage,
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
