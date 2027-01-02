import { prisma } from '../../lib/prisma.js';
import type { Page, Favorite, Prisma } from '../../generated/prisma/client.js';
import type { CreatePageRequest, UpdatePageRequest } from '@librediary/shared';
import { decryptYjsState, isEncryptedYjsState } from '../collaboration/yjs-encrypt.js';
import * as Y from 'yjs';
import {
  assertFormat,
  assertReadableWorkspace,
  isEnvelopeState,
  newLiveHistory,
} from '../../utils/content-format.js';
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
import { checkKeyEpoch, holdKey, holdWorkspace } from '../../utils/key-epoch.js';
import { assertEnvelopeWhenEncrypted, assertFitsWorkspace } from '../../utils/content-form.js';
import { flushLoadedDocument } from '../collaboration/hocuspocus.js';
import { requestAccessRecheck } from '../collaboration/live-notifier.js';
import { storeIncomingCopy } from './incoming-copy.service.js';
import { env } from '../../config/index.js';

// ===========================================
// TYPES
// ===========================================

export type CreatePageInput = CreatePageRequest;
export type UpdatePageInput = UpdatePageRequest;

/** An update that kept the text as an incoming copy: the page is as it was. */
export type UpdatePageResult = Page & { storedAsIncomingCopy?: true };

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
  const type = input.type ?? 'document';
  // A new document page has no copy to compare: it is live from the start. A workspace with
  // envelope documents has no adoption, so there each page must be
  const page = await prisma.$transaction(async (tx) => {
    const { envelope } = await holdWorkspace(tx, orgId);
    const live = (env.LIVE_ADOPTION_ENABLED && type === 'document') || envelope;
    return tx.page.create({
      data: {
        organizationId: orgId,
        createdById: userId,
        title: input.title ?? 'Untitled',
        parentId: input.parentId ?? null,
        icon: input.icon ?? null,
        type,
        position,
        ...(live && newLiveHistory()),
      },
    });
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
async function findOrgPage(
  orgId: string,
  pageId: string,
  db: Prisma.TransactionClient = prisma
): Promise<Page> {
  const page = await db.page.findFirst({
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
 * content, and so does an envelope document.
 */
function hasContentOnlyInYjsState(page: Page): boolean {
  const { organizationId, htmlContent, yjsState } = page;
  if (!yjsState || (htmlContent !== null && !EMPTY_BODIES.includes(htmlContent))) return false;
  if (isEnvelopeState(page)) return true;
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
  fromYjs: boolean | undefined,
  db: Prisma.TransactionClient
): Promise<Page> {
  const target = { id: page.id, organizationId: page.organizationId };
  const unrevisioned = expectedRevision === undefined;
  if (unrevisioned && (fromYjs || hasContentOnlyInYjsState(page))) {
    throw new Error('REVISION_REQUIRED');
  }

  const [updated] = await db.page.updateManyAndReturn({
    where: unrevisioned
      ? {
          ...target,
          // A page that became SYNCED meanwhile has its body in the Yjs state
          syncState: { not: 'SYNCED' },
          OR: [{ htmlContent: null }, { htmlContent: { in: EMPTY_BODIES } }],
        }
      : {
          ...target,
          contentRevision: expectedRevision,
          syncState: { not: 'SYNCED' },
          ...(fromYjs && { htmlContent: null, yjsState: { not: null } }),
        },
    data: { ...data, ...(fromYjs && { htmlFromYjs: true }), contentRevision: { increment: 1 } },
  });
  if (updated) return updated;

  const current = await findOrgPage(page.organizationId, page.id);
  if (unrevisioned) throw new Error('REVISION_REQUIRED');
  throw new PageContentChangedError(current.contentRevision);
}

/**
 * The revision rule of a body save made from outside the page state: the same
 * answers as writeBody gives, from the page as it was read.
 * @throws PageContentChangedError, or Error REVISION_REQUIRED
 */
function assertRevision(page: Page, expectedRevision: number | undefined, fromYjs = false): void {
  if (expectedRevision === undefined) {
    const emptyBody = page.htmlContent === null || EMPTY_BODIES.includes(page.htmlContent);
    if (fromYjs || !emptyBody || hasContentOnlyInYjsState(page)) {
      throw new Error('REVISION_REQUIRED');
    }
    return;
  }
  if (expectedRevision !== page.contentRevision) {
    throw new PageContentChangedError(page.contentRevision);
  }
}

/**
 * The copy that the editor of a SYNCED page derives from the shared document.
 * It never raises contentRevision: only an adoption or a change of state does.
 * The lineage is part of the write, so a copy from an older history is refused.
 * @throws PAGE_NOT_SYNCED
 */
async function writeDerivedCopy(
  page: Page,
  { htmlContent, expectedRevision, yjsLineage }: UpdatePageInput,
  data: Prisma.PageUncheckedUpdateManyInput,
  db: Prisma.TransactionClient
): Promise<Page> {
  if (page.syncState !== 'SYNCED') {
    // The same order of checks as every body save; only then the state
    assertRevision(page, expectedRevision);
    throw new Error('PAGE_NOT_SYNCED');
  }
  if (!yjsLineage || yjsLineage !== page.yjsLineage || typeof htmlContent !== 'string') {
    throw new Error('PAGE_NOT_SYNCED');
  }
  const [updated] = await db.page.updateManyAndReturn({
    where: {
      id: page.id,
      organizationId: page.organizationId,
      syncState: 'SYNCED',
      yjsLineage,
    },
    data,
  });
  if (!updated) throw new Error('PAGE_NOT_SYNCED');
  return updated;
}

/** A change that holds the body is conditional; any other is not. */
function writePage(
  page: Page,
  input: UpdatePageInput,
  data: Prisma.PageUncheckedUpdateManyInput,
  db: Prisma.TransactionClient
): Promise<Page> {
  const { htmlContent, expectedRevision, fromYjs, derived } = input;
  if (derived) return writeDerivedCopy(page, input, data, db);
  if (htmlContent !== undefined) return writeBody(page, expectedRevision, data, fromYjs, db);
  return db.page.update({ where: { id: page.id }, data });
}

/**
 * The state of a page that has no saved text, for a member who can edit it: the
 * browser makes the text from it. The encryption at rest is removed.
 * An envelope document is sent as it is stored, also beside a saved text: only the browser
 * can open it. The answer then names the format.
 */
export async function getUnconvertedState(
  orgId: string,
  pageId: string,
  userId: string
): Promise<{ state: string; contentRevision: number; yjsFormat?: number }> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  if (isEnvelopeState(page) && page.yjsState) {
    return {
      state: Buffer.from(page.yjsState).toString('base64'),
      contentRevision: page.contentRevision,
      yjsFormat: page.yjsFormat,
    };
  }
  if (page.htmlContent !== null) {
    throw new Error('PAGE_HAS_SAVED_TEXT');
  }
  if (!page.yjsState) {
    throw new Error('PAGE_STATE_NOT_FOUND');
  }
  await assertReadableWorkspace(orgId);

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

/** @throws SLUG_ALREADY_EXISTS when another page has the public slug. */
async function assertSlugFree(pageId: string, publicSlug: string | null | undefined) {
  if (publicSlug === undefined || publicSlug === null) return;
  const existingSlug = await prisma.page.findFirst({
    where: { publicSlug, id: { not: pageId } },
  });
  if (existingSlug) {
    throw new Error('SLUG_ALREADY_EXISTS');
  }
}

/**
 * The rules for a write of htmlContent to a SYNCED page, whose body is the Yjs state.
 * Order of the checks: permission (before this), then the revision, then the state.
 * Only the editor's derived save skips the revision: all its clients derive it from
 * one shared document. Returns the answer when the text was kept as an incoming copy,
 * and null when the caller goes on (a derived save, or a page that is not SYNCED).
 */
async function writeToSyncedBody(
  page: Page,
  input: UpdatePageInput,
  userId: string,
  encrypted: boolean,
  keyEpoch: number | undefined
): Promise<UpdatePageResult | null> {
  if (input.htmlContent === undefined || page.syncState !== 'SYNCED') return null;
  if (!input.derived) return keepAsIncomingCopy(page, input, userId, encrypted, keyEpoch);
  assertFitsWorkspace(input.htmlContent ?? '', encrypted);
  return null;
}

/**
 * A write to the body of a SYNCED page that is not the editor's derived save
 * (an outside client, an old tab). The text waits as an incoming copy; the page,
 * and every other field of the request, stay as they are.
 */
async function keepAsIncomingCopy(
  page: Page,
  input: UpdatePageInput,
  userId: string,
  encrypted: boolean,
  keyEpoch: number | undefined
): Promise<UpdatePageResult> {
  assertRevision(page, input.expectedRevision, input.fromYjs);
  // A conversion makes text for a page that has none: this page is not one
  if (input.fromYjs) throw new PageContentChangedError(page.contentRevision);
  await storeIncomingCopy({
    organizationId: page.organizationId,
    pageId: page.id,
    userId,
    htmlContent: input.htmlContent ?? null,
    encrypted,
    keyEpoch,
    contentRevision: page.contentRevision,
    source: input.source,
  });
  return { ...page, storedAsIncomingCopy: true };
}

/**
 * Update a page
 */
export async function updatePage(
  orgId: string,
  pageId: string,
  userId: string,
  input: UpdatePageInput
): Promise<UpdatePageResult> {
  const page = await findOrgPage(orgId, pageId);

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  await assertCanChange(orgId, [pageId], userId);

  // Skip plaintext processing for E2EE workspaces — content is encrypted client-side
  const encrypted = await isOrgEncrypted(orgId);

  const keyEpoch =
    input.htmlContent === undefined ? undefined : await checkKeyEpoch(orgId, input.keyEpoch);

  const kept = await writeToSyncedBody(page, input, userId, encrypted, keyEpoch);
  if (kept) return kept;
  // A page that is not live: its text is stored as given, so check its form here
  assertEnvelopeWhenEncrypted(input.htmlContent, encrypted);

  await assertSlugFree(pageId, input.publicSlug);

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
    ...(input.htmlContent !== undefined && {
      htmlContent: input.htmlContent,
      htmlKeyEpoch: keyEpoch,
    }),
    ...(plainContent !== undefined && { plainContent }),
    updatedById: userId,
  };
  const updated =
    encrypted && keyEpoch !== undefined
      ? await prisma.$transaction(async (tx) => {
          await holdKey(tx, orgId, keyEpoch);
          return writePage(page, input, data, tx);
        })
      : await writePage(page, input, data, prisma);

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
  // Open live connections of a trashed page (and of its descendants) are closed
  requestAccessRecheck(null);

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
           "syncState", "yjsLineage", "yjsFormat"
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
  const source = await findOrgPage(orgId, pageId);

  if (source.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  // The stored state of a SYNCED page can be behind its open document
  if (source.syncState === 'SYNCED' && source.yjsLineage) {
    await flushLoadedDocument({
      organizationId: orgId,
      pageId,
      lineage: source.yjsLineage,
      userId,
    });
  }
  const position = await getNextPosition(orgId, source.parentId);

  return prisma.$transaction(async (tx) => {
    const { envelope } = await holdWorkspace(tx, orgId);
    // After the hold: an upgrade can convert the page until then
    const page = await findOrgPage(orgId, pageId, tx);
    if (page.trashedAt) throw new Error('PAGE_IN_TRASH');
    assertFormat(page, envelope);

    return tx.page.create({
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
        yjsFormat: page.yjsFormat,
        htmlKeyEpoch: page.htmlKeyEpoch,
        yjsKeyEpoch: page.yjsKeyEpoch,
        htmlFromYjs: page.htmlFromYjs,
        // A SYNCED page has the Yjs history of its source: the copy gets a history of
        // its own, so that no device copy of one is merged into the other. A page that
        // waits for a choice keeps both copies and stays so. A LEGACY page needs no field
        ...(page.syncState === 'SYNCED' && newLiveHistory()),
        ...(page.syncState === 'NEEDS_CHOICE' && { syncState: 'NEEDS_CHOICE' }),
        position,
      },
    });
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
  const encrypted = await isOrgEncrypted(orgId);

  // Restore the page (but not descendants - they remain in trash)
  const restored = await prisma.page.update({
    where: { id: pageId },
    data: {
      trashedAt: null,
      parentId,
      position,
      // A page trashed before encryption was enabled can still hold a readable copy
      ...(encrypted && { plainContent: null }),
    },
  });

  invalidatePageTreeCache(orgId);

  // Re-index restored page in Meilisearch (fire-and-forget). Never for an encrypted workspace
  if (!encrypted) {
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
  }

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
