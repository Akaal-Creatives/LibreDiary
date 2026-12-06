import { prisma } from '../../lib/prisma.js';
import type { Page, Favorite, Prisma } from '../../generated/prisma/client.js';
import { decryptYjsState, isEncryptedYjsState } from '../collaboration/yjs-encrypt.js';
import * as Y from 'yjs';
import { yjsDocHasContent } from '../../utils/yjs-to-text.js';
import { generatePublicSlug } from '../public/public.service.js';
import { assertCanChange } from '../permissions/permissions.service.js';
import { triggerWebhooks } from '../webhooks/webhook-delivery.service.js';
import { logAudit } from '../audit/audit.service.js';
import { PageContentChangedError } from '../../utils/errors.js';
import { htmlToText } from '../../utils/html-to-text.js';
import { indexPage, removePage as removePageFromSearch } from '../search/meilisearch.service.js';
import { TtlCache } from '../../utils/ttl-cache.js';
import { logger } from '../../lib/logger.js';

// ===========================================
// TYPES
// ===========================================

export interface CreatePageInput {
  title?: string;
  parentId?: string | null;
  icon?: string | null;
  type?: 'document' | 'canvas';
}

export interface UpdatePageInput {
  title?: string;
  icon?: string | null;
  coverUrl?: string | null;
  isPublic?: boolean;
  publicSlug?: string | null;
  htmlContent?: string | null;
  /** The contentRevision the new htmlContent was made from. */
  expectedRevision?: number;
  /** htmlContent was made from yjsState: store it only while there is no saved text. */
  fromYjs?: true;
}

export interface MovePageInput {
  parentId?: string | null;
  position?: number;
}

export type PageWithChildren = Page & {
  children: PageWithChildren[];
};

export type FavoriteWithPage = Favorite & {
  page: Page;
};

// ===========================================
// HELPERS
// ===========================================

/**
 * Check if an organisation has E2EE enabled.
 * When encrypted, the server skips plaintext processing (search indexing, text extraction).
 */
export async function isOrgEncrypted(orgId: string): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { isEncrypted: true },
  });
  return org?.isEncrypted ?? false;
}

// ===========================================
// PAGE TREE CACHE
// ===========================================

// Cache page trees per organisation for 30 seconds
const pageTreeCache = new TtlCache<PageWithChildren[]>(30_000);

export function invalidatePageTreeCache(orgId: string): void {
  pageTreeCache.invalidate(`tree:${orgId}`);
}

/** Clear all page tree caches (for testing) */
export function clearPageTreeCache(): void {
  pageTreeCache.clear();
}

// ===========================================
// PAGE CRUD
// ===========================================

/**
 * Get the next position for a sibling page
 */
export async function getNextPosition(orgId: string, parentId: string | null): Promise<number> {
  const maxPosition = await prisma.page.aggregate({
    where: {
      organizationId: orgId,
      parentId: parentId ?? null,
      trashedAt: null,
    },
    _max: {
      position: true,
    },
  });

  return (maxPosition._max.position ?? -1) + 1;
}

/**
 * Create a new page
 */
export async function createPage(
  orgId: string,
  userId: string,
  input: CreatePageInput
): Promise<Page> {
  // Validate parent exists in same org if provided
  if (input.parentId) {
    const parent = await prisma.page.findFirst({
      where: {
        id: input.parentId,
        organizationId: orgId,
        trashedAt: null,
      },
    });

    if (!parent) {
      throw new Error('INVALID_PARENT');
    }
  }

  const position = await getNextPosition(orgId, input.parentId ?? null);

  const page = await prisma.page.create({
    data: {
      organizationId: orgId,
      createdById: userId,
      title: input.title ?? 'Untitled',
      parentId: input.parentId ?? null,
      icon: input.icon ?? null,
      type: input.type ?? 'document',
      position,
    },
  });

  invalidatePageTreeCache(orgId);

  triggerWebhooks(orgId, 'page.created', { pageId: page.id, title: page.title }).catch((err) =>
    logger.error(err, '[webhook] page.created delivery failed')
  );

  logAudit({
    action: 'PAGE_CREATED',
    userId,
    organizationId: orgId,
    resourceType: 'page',
    resourceId: page.id,
    metadata: { title: page.title },
  });

  return page;
}

/**
 * Build a tree structure from flat pages array
 */
export function buildPageTree(pages: Page[]): PageWithChildren[] {
  // Create a map for O(1) lookups
  const pageMap = new Map<string, PageWithChildren>();
  const rootPages: PageWithChildren[] = [];

  // First pass: create PageWithChildren objects
  for (const page of pages) {
    pageMap.set(page.id, { ...page, children: [] });
  }

  // Second pass: build the tree
  for (const page of pages) {
    const pageWithChildren = pageMap.get(page.id)!;

    if (page.parentId && pageMap.has(page.parentId)) {
      // Add to parent's children
      pageMap.get(page.parentId)!.children.push(pageWithChildren);
    } else {
      // Root page (no parent or parent not in list)
      rootPages.push(pageWithChildren);
    }
  }

  // Sort children by position at each level
  const sortByPosition = (a: PageWithChildren, b: PageWithChildren) => a.position - b.position;

  function sortTree(nodes: PageWithChildren[]): void {
    nodes.sort(sortByPosition);
    for (const node of nodes) {
      sortTree(node.children);
    }
  }

  sortTree(rootPages);

  return rootPages;
}

/**
 * Get page tree for an organization
 */
export async function getPageTree(orgId: string): Promise<PageWithChildren[]> {
  const cacheKey = `tree:${orgId}`;
  const cached = pageTreeCache.get(cacheKey);
  if (cached) return cached;

  const pages = (await prisma.page.findMany({
    where: {
      organizationId: orgId,
      trashedAt: null,
    },
    select: {
      id: true,
      organizationId: true,
      parentId: true,
      position: true,
      title: true,
      icon: true,
      coverUrl: true,
      isPublic: true,
      publicSlug: true,
      trashedAt: true,
      createdById: true,
      updatedById: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: [{ parentId: 'asc' }, { position: 'asc' }],
  })) as unknown as Page[];

  const tree = buildPageTree(pages);
  pageTreeCache.set(cacheKey, tree);
  return tree;
}

/**
 * Get a single page by ID
 */
export async function getPage(orgId: string, pageId: string): Promise<Page | null> {
  return prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId: orgId,
    },
  });
}

/** The page of this organisation, in the bin or not. */
async function findOrgPage(orgId: string, pageId: string): Promise<Page> {
  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId: orgId,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  return page;
}

/** Empty bodies: with an empty state, a save with no revision can replace only these. */
const EMPTY_BODIES = ['', '<p></p>', '<p><br></p>'];

/** The stored state without the encryption at rest of an encrypted workspace. */
export function openState(yjsState: Uint8Array, orgId: string): Buffer {
  const state = Buffer.from(yjsState);
  return isEncryptedYjsState(state) ? decryptYjsState(state, orgId) : state;
}

/**
 * A duplicated, templated or imported page can have its text only in yjsState,
 * beside no htmlContent or an empty one. A state that cannot be read counts as
 * content.
 */
function hasContentOnlyInYjsState({ organizationId, htmlContent, yjsState }: Page): boolean {
  if (!yjsState || (htmlContent !== null && !EMPTY_BODIES.includes(htmlContent))) return false;
  try {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(openState(yjsState, organizationId)));
    return yjsDocHasContent(doc);
  } catch (error) {
    logger.warn(
      error,
      '[pages] cannot read the yjsState of a page of organisation %s',
      organizationId
    );
    return true;
  }
}

/**
 * Store a change of the body, in one statement, only if the stored body is the
 * one it was made from. With no revision, only an empty body can be replaced.
 * A conversion also needs that there is no saved text, and marks the page.
 * @throws PageContentChangedError, or Error REVISION_REQUIRED
 */
async function writeBody(
  page: Page,
  expectedRevision: number | undefined,
  data: Prisma.PageUncheckedUpdateManyInput,
  fromYjs = false
): Promise<Page> {
  const target = { id: page.id, organizationId: page.organizationId };
  const unrevisioned = expectedRevision === undefined;
  if (unrevisioned && (fromYjs || hasContentOnlyInYjsState(page))) {
    throw new Error('REVISION_REQUIRED');
  }

  const [updated] = await prisma.page.updateManyAndReturn({
    where: unrevisioned
      ? { ...target, OR: [{ htmlContent: null }, { htmlContent: { in: EMPTY_BODIES } }] }
      : {
          ...target,
          contentRevision: expectedRevision,
          ...(fromYjs && { htmlContent: null, yjsState: { not: null } }),
        },
    data: { ...data, ...(fromYjs && { htmlFromYjs: true }), contentRevision: { increment: 1 } },
  });
  if (updated) return updated;

  const current = await findOrgPage(page.organizationId, page.id);
  if (unrevisioned) throw new Error('REVISION_REQUIRED');
  throw new PageContentChangedError(current.contentRevision);
}

/** A change that holds the body is conditional; any other is not. */
function writePage(
  page: Page,
  { htmlContent, expectedRevision, fromYjs }: UpdatePageInput,
  data: Prisma.PageUncheckedUpdateManyInput
): Promise<Page> {
  if (htmlContent !== undefined) return writeBody(page, expectedRevision, data, fromYjs);
  return prisma.page.update({ where: { id: page.id }, data });
}

/**
 * The state of a page that has no saved text, for a member who can edit it: the
 * browser makes the text from it. The encryption at rest is removed.
 */
export async function getUnconvertedState(
  orgId: string,
  pageId: string,
  userId: string
): Promise<{ state: string; contentRevision: number }> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  if (page.htmlContent !== null) {
    throw new Error('PAGE_HAS_SAVED_TEXT');
  }
  if (!page.yjsState) {
    throw new Error('PAGE_STATE_NOT_FOUND');
  }

  try {
    const state = openState(page.yjsState, orgId).toString('base64');
    return { state, contentRevision: page.contentRevision };
  } catch (error) {
    logger.warn(error, '[pages] cannot read the yjsState of a page of organisation %s', orgId);
    throw new Error('PAGE_STATE_UNREADABLE', { cause: error });
  }
}

/** Tell the search index and the webhooks that a page changed. */
export function announcePageUpdate(page: Page, encrypted: boolean, plainContent?: string): void {
  const { id, organizationId: orgId, title } = page;
  // Skip search indexing for E2EE workspaces — encrypted content cannot be searched server-side
  if (!encrypted) {
    indexPage({
      id,
      title,
      plainContent: plainContent ?? page.plainContent ?? '',
      orgId,
      createdById: page.createdById,
      createdAt: Math.floor(page.createdAt.getTime() / 1000),
      updatedAt: Math.floor(page.updatedAt.getTime() / 1000),
    }).catch((err) => {
      logger.error(err, '[meilisearch] failed to index page %s', id);
    });
  }

  triggerWebhooks(orgId, 'page.updated', { pageId: id, title }).catch((err) => {
    logger.error(err, '[webhook] page.updated delivery failed');
  });
}

/**
 * Update a page
 */
export async function updatePage(
  orgId: string,
  pageId: string,
  userId: string,
  input: UpdatePageInput
): Promise<Page> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  // Validate public slug uniqueness if provided
  if (input.publicSlug !== undefined && input.publicSlug !== null) {
    const existingSlug = await prisma.page.findFirst({
      where: {
        publicSlug: input.publicSlug,
        id: { not: pageId },
      },
    });

    if (existingSlug) {
      throw new Error('SLUG_ALREADY_EXISTS');
    }
  }

  // Skip plaintext processing for E2EE workspaces — content is encrypted client-side
  const encrypted = await isOrgEncrypted(orgId);

  // Block public sharing for encrypted workspaces — content is E2EE and cannot be viewed publicly
  if (input.isPublic === true && encrypted) {
    throw new Error('PUBLIC_SHARING_DISABLED_ENCRYPTED');
  }

  // Auto-generate slug when making page public without providing one
  let autoGeneratedSlug: string | undefined;
  if (input.isPublic === true && !page.publicSlug && input.publicSlug === undefined) {
    autoGeneratedSlug = await generatePublicSlug(page.title);
  }
  const plainContent =
    !encrypted && input.htmlContent !== undefined ? htmlToText(input.htmlContent ?? '') : undefined;

  const data = {
    ...(input.title !== undefined && { title: input.title }),
    ...(input.icon !== undefined && { icon: input.icon }),
    ...(input.coverUrl !== undefined && { coverUrl: input.coverUrl }),
    ...(input.isPublic !== undefined && { isPublic: input.isPublic }),
    ...(input.publicSlug !== undefined && { publicSlug: input.publicSlug }),
    ...(autoGeneratedSlug !== undefined && { publicSlug: autoGeneratedSlug }),
    ...(input.htmlContent !== undefined && { htmlContent: input.htmlContent }),
    ...(plainContent !== undefined && { plainContent }),
    updatedById: userId,
  };
  const updated = await writePage(page, input, data);

  announcePageUpdate(updated, encrypted, plainContent);

  // Log public/private changes specifically, otherwise general update
  if (input.isPublic === true && !page.isPublic) {
    logAudit({
      action: 'PAGE_MADE_PUBLIC',
      userId,
      organizationId: orgId,
      resourceType: 'page',
      resourceId: pageId,
    });
  } else if (input.isPublic === false && page.isPublic) {
    logAudit({
      action: 'PAGE_MADE_PRIVATE',
      userId,
      organizationId: orgId,
      resourceType: 'page',
      resourceId: pageId,
    });
  } else {
    logAudit({
      action: 'PAGE_UPDATED',
      userId,
      organizationId: orgId,
      resourceType: 'page',
      resourceId: pageId,
    });
  }

  return updated;
}

/**
 * Soft delete a page (move to trash)
 */
export async function trashPage(orgId: string, pageId: string, userId: string): Promise<void> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_ALREADY_IN_TRASH');
  }

  // Trash the page and all its descendants, if the user may change all of them
  const allIds = [pageId, ...(await getDescendantIds(orgId, pageId))];
  await assertCanChange(orgId, allIds, userId);
  await prisma.page.updateMany({
    where: {
      id: { in: allIds },
      organizationId: orgId,
    },
    data: {
      trashedAt: new Date(),
    },
  });

  invalidatePageTreeCache(orgId);

  // Remove from Meilisearch index (fire-and-forget)
  removePageFromSearch(pageId).catch((err) => {
    logger.error(err, '[meilisearch] failed to remove page %s', pageId);
  });

  triggerWebhooks(orgId, 'page.deleted', { pageId, title: page.title }).catch((err) =>
    logger.error(err, '[webhook] page.deleted delivery failed')
  );

  logAudit({
    action: 'PAGE_TRASHED',
    organizationId: orgId,
    resourceType: 'page',
    resourceId: pageId,
    metadata: { title: page.title },
  });
}

/**
 * Get all descendant IDs of a page using a recursive CTE
 * to fetch the entire descendant tree in a single query.
 */
async function getDescendantIds(orgId: string, pageId: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `WITH RECURSIVE descendant_cte AS (
      SELECT p."id" FROM "Page" p
      WHERE p."parentId" = $1 AND p."organizationId" = $2 AND p."trashedAt" IS NULL
      UNION ALL
      SELECT child."id" FROM "Page" child
      INNER JOIN descendant_cte d ON child."parentId" = d."id"
      WHERE child."organizationId" = $2 AND child."trashedAt" IS NULL
    )
    SELECT "id" FROM descendant_cte`,
    pageId,
    orgId
  );

  return rows.map((row) => row.id);
}

// ===========================================
// HIERARCHY OPERATIONS
// ===========================================

/**
 * Check if pageId is an ancestor of targetId
 */
async function isAncestor(orgId: string, pageId: string, targetId: string): Promise<boolean> {
  // Get ancestors of target
  const ancestors = await getPageAncestors(orgId, targetId);
  return ancestors.some((ancestor) => ancestor.id === pageId);
}

/**
 * Validate that a move operation won't create a circular reference
 */
export async function validateMove(
  orgId: string,
  pageId: string,
  newParentId: string | null
): Promise<void> {
  // Moving to root is always valid
  if (newParentId === null) {
    return;
  }

  // Cannot move page to itself
  if (pageId === newParentId) {
    throw new Error('INVALID_PARENT');
  }

  // Check if new parent exists in same org
  const newParent = await prisma.page.findFirst({
    where: {
      id: newParentId,
      organizationId: orgId,
      trashedAt: null,
    },
  });

  if (!newParent) {
    throw new Error('INVALID_PARENT');
  }

  // Check if new parent is a descendant of the page being moved
  const isDescendant = await isAncestor(orgId, pageId, newParentId);
  if (isDescendant) {
    throw new Error('INVALID_PARENT');
  }
}

/**
 * Move a page to a new parent and/or position
 */
export async function movePage(
  orgId: string,
  pageId: string,
  userId: string,
  input: MovePageInput
): Promise<Page> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  const newParentId = input.parentId !== undefined ? input.parentId : page.parentId;

  // Validate move if parent is changing
  if (newParentId !== page.parentId) {
    await validateMove(orgId, pageId, newParentId);
  }

  // Calculate position
  let position: number;
  if (input.position !== undefined) {
    position = input.position;
  } else if (newParentId !== page.parentId) {
    // Moving to new parent, get next position
    position = await getNextPosition(orgId, newParentId);
  } else {
    // Keep current position
    position = page.position;
  }

  // Update positions of other siblings if needed
  if (input.position !== undefined) {
    // Shift siblings at or after the target position
    await prisma.page.updateMany({
      where: {
        organizationId: orgId,
        parentId: newParentId,
        position: { gte: position },
        id: { not: pageId },
        trashedAt: null,
      },
      data: {
        position: { increment: 1 },
      },
    });
  }

  const movedPage = await prisma.page.update({
    where: { id: pageId },
    data: {
      parentId: newParentId,
      position,
    },
  });

  invalidatePageTreeCache(orgId);

  return movedPage;
}

/**
 * Get ancestors of a page (for breadcrumbs) using a recursive CTE
 * to fetch the entire ancestor chain in a single query.
 */
export async function getPageAncestors(orgId: string, pageId: string): Promise<Page[]> {
  const page = await findOrgPage(orgId, pageId);

  if (!page.parentId) {
    return [];
  }

  const ancestors = await prisma.$queryRawUnsafe<Page[]>(
    `WITH RECURSIVE ancestor_cte AS (
      SELECT p.*, 0 AS depth FROM "Page" p
      WHERE p."id" = $1 AND p."organizationId" = $2
      UNION ALL
      SELECT parent.*, a.depth + 1 FROM "Page" parent
      INNER JOIN ancestor_cte a ON a."parentId" = parent."id"
      WHERE parent."organizationId" = $2
    )
    SELECT "id", "organizationId", "parentId", "position", "title", "icon",
           "coverUrl", "yjsState", "htmlContent", "plainContent", "isPublic",
           "publicSlug", "trashedAt", "createdById", "updatedById",
           "createdAt", "updatedAt", "contentRevision", "htmlFromYjs",
           "syncState", "yjsLineage"
    FROM ancestor_cte
    WHERE depth > 0
    ORDER BY depth DESC`,
    pageId,
    orgId
  );

  return ancestors;
}

/**
 * Duplicate a page (without children)
 */
export async function duplicatePage(orgId: string, pageId: string, userId: string): Promise<Page> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  const position = await getNextPosition(orgId, page.parentId);

  return prisma.page.create({
    data: {
      organizationId: orgId,
      createdById: userId,
      parentId: page.parentId,
      title: `${page.title} (copy)`,
      icon: page.icon,
      coverUrl: page.coverUrl,
      type: page.type,
      // Both copies of the body, as stored (ciphertext in an encrypted workspace).
      // yjsState also holds the annotations and the elements of a canvas
      htmlContent: page.htmlContent,
      plainContent: page.plainContent,
      yjsState: page.yjsState,
      htmlFromYjs: page.htmlFromYjs,
      position,
    },
  });
}

// ===========================================
// TRASH OPERATIONS
// ===========================================

/**
 * Get trashed pages for an organization
 */
export async function getTrashedPages(orgId: string): Promise<Page[]> {
  return prisma.page.findMany({
    where: {
      organizationId: orgId,
      trashedAt: { not: null },
    },
    orderBy: { trashedAt: 'desc' },
  });
}

/**
 * Restore a page from trash
 */
export async function restorePage(orgId: string, pageId: string, userId: string): Promise<Page> {
  const page = await findOrgPage(orgId, pageId);

  if (!page.trashedAt) {
    throw new Error('PAGE_NOT_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  // Check if parent still exists and is not trashed
  let parentId = page.parentId;
  if (parentId) {
    const parent = await prisma.page.findFirst({
      where: {
        id: parentId,
        organizationId: orgId,
        trashedAt: null,
      },
    });

    // If parent is trashed or deleted, restore to root
    if (!parent) {
      parentId = null;
    }
  }

  const position = await getNextPosition(orgId, parentId);

  // Restore the page (but not descendants - they remain in trash)
  const restored = await prisma.page.update({
    where: { id: pageId },
    data: {
      trashedAt: null,
      parentId,
      position,
    },
  });

  invalidatePageTreeCache(orgId);

  // Re-index restored page in Meilisearch (fire-and-forget)
  indexPage({
    id: restored.id,
    title: restored.title,
    plainContent: restored.plainContent ?? '',
    orgId: orgId,
    createdById: restored.createdById,
    createdAt: Math.floor(restored.createdAt.getTime() / 1000),
    updatedAt: Math.floor(restored.updatedAt.getTime() / 1000),
  }).catch((err) => {
    logger.error(err, '[meilisearch] failed to re-index restored page %s', restored.id);
  });

  logAudit({
    action: 'PAGE_RESTORED',
    organizationId: orgId,
    resourceType: 'page',
    resourceId: pageId,
    metadata: { title: restored.title },
  });

  return restored;
}

/**
 * Permanently delete a page from trash
 */
export async function permanentlyDeletePage(
  orgId: string,
  pageId: string,
  userId: string
): Promise<void> {
  const page = await findOrgPage(orgId, pageId);

  if (!page.trashedAt) {
    throw new Error('PAGE_NOT_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  // Remove from Meilisearch index (fire-and-forget)
  removePageFromSearch(pageId).catch((err) => {
    logger.error(err, '[meilisearch] failed to remove permanently deleted page %s', pageId);
  });

  // Delete the page (Prisma will cascade to favorites)
  await prisma.page.delete({
    where: { id: pageId },
  });

  invalidatePageTreeCache(orgId);

  logAudit({
    action: 'PAGE_DELETED_PERMANENTLY',
    organizationId: orgId,
    resourceType: 'page',
    resourceId: pageId,
    metadata: { title: page.title },
  });
}

// ===========================================
// FAVORITES
// ===========================================

/**
 * Get next position for a user's favorite
 */
async function getNextFavoritePosition(userId: string): Promise<number> {
  const maxPosition = await prisma.favorite.aggregate({
    where: { userId },
    _max: {
      position: true,
    },
  });

  return (maxPosition._max.position ?? -1) + 1;
}

/**
 * Get user's favorites for an organization
 */
export async function getUserFavorites(orgId: string, userId: string): Promise<FavoriteWithPage[]> {
  return prisma.favorite.findMany({
    where: {
      userId,
      page: {
        organizationId: orgId,
        trashedAt: null,
      },
    },
    include: {
      page: true,
    },
    orderBy: { position: 'asc' },
  });
}

/**
 * Add a page to favorites
 */
export async function addFavorite(
  userId: string,
  pageId: string,
  orgId: string
): Promise<Favorite> {
  // Verify page exists in the org
  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId: orgId,
      trashedAt: null,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  // Check if already favorited
  const existing = await prisma.favorite.findUnique({
    where: {
      userId_pageId: {
        userId,
        pageId,
      },
    },
  });

  if (existing) {
    throw new Error('FAVORITE_EXISTS');
  }

  const position = await getNextFavoritePosition(userId);

  return prisma.favorite.create({
    data: {
      userId,
      pageId,
      position,
    },
  });
}

/**
 * Remove a page from favorites
 */
export async function removeFavorite(userId: string, pageId: string): Promise<void> {
  const favorite = await prisma.favorite.findUnique({
    where: {
      userId_pageId: {
        userId,
        pageId,
      },
    },
  });

  if (!favorite) {
    throw new Error('FAVORITE_NOT_FOUND');
  }

  await prisma.favorite.delete({
    where: { id: favorite.id },
  });
}

/**
 * Reorder favorites
 */
export async function reorderFavorites(userId: string, orderedIds: string[]): Promise<void> {
  // Verify all favorites belong to the user
  const favorites = await prisma.favorite.findMany({
    where: { userId },
    select: { id: true },
  });

  const favoriteIdSet = new Set(favorites.map((f) => f.id));

  for (const id of orderedIds) {
    if (!favoriteIdSet.has(id)) {
      throw new Error('FAVORITE_NOT_FOUND');
    }
  }

  // Update positions
  await prisma.$transaction(
    orderedIds.map((id, index) =>
      prisma.favorite.update({
        where: { id },
        data: { position: index },
      })
    )
  );
}
