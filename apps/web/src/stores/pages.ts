import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import type { Page, PageWithChildren } from '@librediary/shared';
import { isSealedContent } from '@librediary/shared/utils';
import { pagesService } from '@/services';
import type { CreatePageInput, UpdatePageInput, MovePageInput, FavoriteWithPage } from '@/services';
import { useAuthStore } from './auth';
import { useEncryption } from '@/composables/useEncryption';
import {
  isPlainWorkspace,
  sealAndSend,
  workspaceKeyOf,
  workspaceKeyState,
  WorkspaceLockedError,
} from '@/composables/useWorkspaceCipher';
import { FIRST_KEY_EPOCH } from '@/services/workspace-key';
import { ApiError } from '@/services/api';
import {
  loadFavoritesSnapshot,
  loadTreeSnapshot,
  saveFavoritesSnapshot,
  saveTreeSnapshot,
} from '@/services/offline-cache';
import { localWriteEpoch, onLocalWipe } from '@/services/local-db';
import {
  PAGE_PATCH_TIMEOUT_MS,
  discardPagePatchFields,
  isPagePatch,
  listPagePatches,
  queuePagePatch,
  replayPagePatches,
  withPageOutboxLock,
  type PagePatch,
  type PageReplayResult,
} from '@/services/page-offline';
import { canSaveLater } from '@/services/offline-errors';
import { createRetryBackoff } from '@/services/retry-backoff';
import { useToast } from '@/composables/useToast';
import { i18n } from '@/i18n';

/** `{userId}/{orgId}`: whose workspace a tree or favourites list belongs to. */
type CacheOwner = { userId: string; orgId: string; key: string };

function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'NETWORK_ERROR';
}

/** The queued title and icon changes of one workspace, by page id. */
type QueuedPatches = Map<string, PagePatch>;

/**
 * Read the queue to lay it over a server answer. A failed read must not fail
 * the fetch: the answer then shows as it came.
 */
async function queuedPatches(owner: CacheOwner | null): Promise<QueuedPatches> {
  if (!owner) return new Map();
  try {
    const entries = await listPagePatches(owner.userId);
    return new Map(
      entries.filter((e) => e.orgId === owner.orgId).map((e) => [e.pageId, e.patch] as const)
    );
  } catch (error) {
    console.warn('Failed to read the queued page changes:', error);
    return new Map();
  }
}

/** The title and icon of an update, without the fields that have no value. */
function pagePatchOf({ title, icon }: UpdatePageInput): PagePatch {
  return {
    ...(title !== undefined && { title }),
    ...(icon !== undefined && { icon }),
  };
}

function withQueued<T extends Page>(page: T, patches: QueuedPatches): T {
  const patch = patches.get(page.id);
  return patch ? { ...page, ...patch } : page;
}

function favoritesWithQueued(list: FavoriteWithPage[], patches: QueuedPatches): FavoriteWithPage[] {
  if (patches.size === 0) return list;
  return list.map((fav) => ({ ...fav, page: withQueued(fav.page, patches) }));
}

function treeWithQueued(tree: PageWithChildren[], patches: QueuedPatches): PageWithChildren[] {
  if (patches.size === 0) return tree;
  return tree.map((node) => ({
    ...withQueued(node, patches),
    children: treeWithQueued(node.children ?? [], patches),
  }));
}

export const usePagesStore = defineStore('pages', () => {
  // ===========================================
  // STATE
  // ===========================================

  const pages = ref<Map<string, Page>>(new Map());
  const pageTree = ref<PageWithChildren[]>([]);
  const currentPageId = ref<string | null>(null);
  const ancestors = ref<Page[]>([]);
  const favorites = ref<FavoriteWithPage[]>([]);
  const trashedPages = ref<Page[]>([]);
  const expandedPageIds = ref<Set<string>>(new Set());
  const fetchedPageIds = ref<Set<string>>(new Set());
  // Pages whose htmlContent in memory is still ciphertext: never served from memory
  const lockedPageIds = ref<Set<string>>(new Set());
  const loading = ref(false);
  const favoritesLoading = ref(false);
  const trashLoading = ref(false);
  /** Page title and icon changes of the signed-in user that wait for the server. */
  const pendingPagePatches = ref(0);
  let outboxSync: Promise<void> | null = null;
  const outboxBackoff = createRetryBackoff(() => requestPageOutboxSync());
  // A logout or lock deleted the queue
  onLocalWipe(() => {
    outboxBackoff.cancel();
    pendingPagePatches.value = 0;
  });
  // Whose workspace the tree and the favourites in memory belong to. Only
  // these are written to the offline cache, so data from another workspace
  // or user is never saved under the current one.
  const treeOwner = ref<string | null>(null);
  const favoritesOwner = ref<string | null>(null);
  // A newer fetch wins over a slower older one (and over a cache read).
  let treeRequest = 0;
  let favoritesRequest = 0;

  // ===========================================
  // GETTERS
  // ===========================================

  const currentPage = computed(() =>
    currentPageId.value ? (pages.value.get(currentPageId.value) ?? null) : null
  );

  const rootPages = computed(() => pageTree.value.filter((page) => !page.parentId));

  const isFavorite = computed(
    () => (pageId: string) => favorites.value.some((fav) => fav.pageId === pageId)
  );

  const favoritePages = computed(() => favorites.value.map((fav) => fav.page));

  // ===========================================
  // HELPER FUNCTIONS
  // ===========================================

  function getOrgId(): string {
    const authStore = useAuthStore();
    if (!authStore.currentOrganizationId) {
      throw new Error('No organization selected');
    }
    return authStore.currentOrganizationId;
  }

  function cacheOwner(): CacheOwner | null {
    const authStore = useAuthStore();
    const userId = authStore.user?.id;
    const orgId = authStore.currentOrganizationId;
    return userId && orgId ? { userId, orgId, key: `${userId}/${orgId}` } : null;
  }

  // Offline cache writes. Not awaited: the in-memory state is the source of
  // truth, and a failed write only means less is available offline.
  watch(pageTree, (tree) => {
    const owner = cacheOwner();
    if (!owner || treeOwner.value !== owner.key) return;
    saveTreeSnapshot(owner.userId, owner.orgId, tree).catch((error: unknown) => {
      console.warn('Failed to save the page tree for offline use:', error);
    });
  });

  watch(
    favorites,
    (list) => {
      const owner = cacheOwner();
      if (!owner || favoritesOwner.value !== owner.key) return;
      saveFavoritesSnapshot(owner.userId, owner.orgId, list).catch((error: unknown) => {
        console.warn('Failed to save the favourites for offline use:', error);
      });
    },
    { deep: true }
  );

  // ===========================================
  // E2EE HELPERS
  // ===========================================

  /**
   * Decrypt page htmlContent if the workspace is encrypted.
   * Returns the page with decrypted content, or as-is if not encrypted.
   */
  async function decryptPageContent(page: Page): Promise<Page> {
    if (!page.htmlContent) {
      lockedPageIds.value.delete(page.id);
      return page;
    }

    const key = isPlainWorkspace(page.organizationId)
      ? 'plain'
      : await workspaceKeyOf(page.organizationId, page.htmlKeyEpoch ?? FIRST_KEY_EPOCH);
    // No key, or not the one that sealed this text: the page shows as locked
    if (key === null) lockedPageIds.value.add(page.id);
    else lockedPageIds.value.delete(page.id);
    if (key === null || key === 'plain') return page;
    // Written before encryption was turned on, and not saved since: still readable text
    if (!isSealedContent(page.htmlContent)) return page;

    const { decryptContent } = useEncryption();
    const decrypted = await decryptContent(page.htmlContent, key.key);
    return { ...page, htmlContent: decrypted };
  }

  /**
   * Send a change of a page. A body goes in the form that the workspace stores: sealed, with the
   * number of the key, in an encrypted workspace. An empty body is not sealed, and names the
   * number too: the server asks for it with every body.
   * @throws WorkspaceLockedError when content would be sent unencrypted, or as sealAndSend()
   */
  async function sendUpdate<T>(
    orgId: string,
    input: UpdatePageInput,
    send: (input: UpdatePageInput) => Promise<T>
  ): Promise<T> {
    const { htmlContent } = input;
    if (htmlContent === undefined) return send(input);

    const state = await workspaceKeyState(orgId);
    switch (state.kind) {
      case 'plain':
        return send(input);
      case 'locked':
        if (!htmlContent) return send(input);
        throw new WorkspaceLockedError();
      case 'key':
        return sealAndSend(
          orgId,
          async (key) => {
            if (!htmlContent) return { ...input, keyEpoch: key.keyEpoch };
            const { sealed, keyEpoch } = await useEncryption().encryptContent(htmlContent, key);
            return { ...input, htmlContent: sealed, keyEpoch };
          },
          send
        );
      default: {
        const unknownState: never = state;
        throw new Error(`Unknown workspace key state: ${JSON.stringify(unknownState)}`);
      }
    }
  }

  /**
   * Flatten tree to populate pages map
   */
  function flattenTree(tree: PageWithChildren[]): Page[] {
    const result: Page[] = [];
    function traverse(nodes: PageWithChildren[]) {
      for (const node of nodes) {
        // Extract just the Page fields (exclude children)
        const { children, ...page } = node;
        result.push(page);
        if (children && children.length > 0) {
          traverse(children);
        }
      }
    }
    traverse(tree);
    return result;
  }

  /**
   * Update tree with a modified page
   */
  function updatePageInTree(tree: PageWithChildren[], updatedPage: Page): PageWithChildren[] {
    return tree.map((node) => {
      if (node.id === updatedPage.id) {
        return { ...updatedPage, children: node.children };
      }
      if (node.children && node.children.length > 0) {
        return { ...node, children: updatePageInTree(node.children, updatedPage) };
      }
      return node;
    });
  }

  /**
   * Remove page from tree
   */
  function removePageFromTree(tree: PageWithChildren[], pageId: string): PageWithChildren[] {
    return tree
      .filter((node) => node.id !== pageId)
      .map((node) => {
        if (node.children && node.children.length > 0) {
          return { ...node, children: removePageFromTree(node.children, pageId) };
        }
        return node;
      });
  }

  /**
   * Insert a page into the tree at the correct position
   */
  function insertIntoTree(
    tree: PageWithChildren[],
    newPage: Page,
    parentId: string | null
  ): PageWithChildren[] {
    const node: PageWithChildren = { ...newPage, children: [] };

    if (!parentId) {
      // Insert at root level, sorted by position
      const result = [...tree, node];
      result.sort((a, b) => a.position - b.position);
      return result;
    }

    return tree.map((item) => {
      if (item.id === parentId) {
        const children = [...item.children, node];
        children.sort((a, b) => a.position - b.position);
        return { ...item, children };
      }
      if (item.children.length > 0) {
        return { ...item, children: insertIntoTree(item.children, newPage, parentId) };
      }
      return item;
    });
  }

  // ===========================================
  // BASIC ACTIONS
  // ===========================================

  function setPages(newPages: Page[]) {
    pages.value.clear();
    for (const page of newPages) {
      pages.value.set(page.id, page);
    }
  }

  function setPageTree(tree: PageWithChildren[]) {
    pageTree.value = tree;
    // Also populate the flat pages map
    const flatPages = flattenTree(tree);
    setPages(flatPages);
  }

  function setCurrentPage(pageId: string | null) {
    currentPageId.value = pageId;
  }

  function updatePage(page: Page) {
    pages.value.set(page.id, page);
    // Update in tree as well
    pageTree.value = updatePageInTree(pageTree.value, page);
  }

  function removePage(pageId: string) {
    pages.value.delete(pageId);
    pageTree.value = removePageFromTree(pageTree.value, pageId);
  }

  function toggleExpanded(pageId: string) {
    if (expandedPageIds.value.has(pageId)) {
      expandedPageIds.value.delete(pageId);
    } else {
      expandedPageIds.value.add(pageId);
    }
  }

  function expandToPage(_pageId: string) {
    // Expand all ancestors of the page
    for (const ancestor of ancestors.value) {
      expandedPageIds.value.add(ancestor.id);
    }
  }

  function hasPageContent(pageId: string): boolean {
    return fetchedPageIds.value.has(pageId);
  }

  /** The page was fetched while locked, so its htmlContent is not readable text. */
  function isCiphertext(pageId: string): boolean {
    return lockedPageIds.value.has(pageId);
  }

  // ===========================================
  // API ACTIONS - PAGE CRUD
  // ===========================================

  /**
   * Show the cached tree of this workspace at once (if there is one and
   * nothing newer arrived), then refresh it from the network. Offline, the
   * cached tree stays and no error is thrown.
   */
  async function fetchPageTree(): Promise<void> {
    const orgId = getOrgId();
    const owner = cacheOwner();
    const request = ++treeRequest;
    loading.value = true;
    try {
      if (owner && treeOwner.value !== owner.key) {
        const cached = await loadTreeSnapshot(owner.userId, owner.orgId).catch(() => null);
        const patches = await queuedPatches(owner);
        if (cached && request === treeRequest && cacheOwner()?.key === owner.key) {
          setPageTree(treeWithQueued(cached, patches));
          treeOwner.value = owner.key;
          loading.value = false;
        }
      }
      try {
        const data = await pagesService.getPageTree(orgId);
        const patches = await queuedPatches(owner);
        if (request !== treeRequest) return;
        treeOwner.value = owner?.key ?? null;
        setPageTree(treeWithQueued(data.pages, patches));
      } catch (error) {
        if (isNetworkError(error) && owner && treeOwner.value === owner.key) return;
        throw error;
      }
    } finally {
      if (request === treeRequest) loading.value = false;
    }
  }

  /** A page from the server, readable and with its queued changes on top. */
  async function readServerPage(page: Page, owner: CacheOwner | null): Promise<Page> {
    const decrypted = await decryptPageContent(page);
    return withQueued(decrypted, await queuedPatches(owner));
  }

  /** `fresh`: always ask the server, never answer from memory. */
  async function fetchPage(pageId: string, { fresh = false } = {}): Promise<Page> {
    const orgId = getOrgId();
    const owner = cacheOwner();
    const cached = pages.value.get(pageId);

    if (!fresh && cached && fetchedPageIds.value.has(pageId) && !isCiphertext(pageId)) {
      // Background refresh — no loading state
      pagesService
        .getPage(orgId, pageId)
        .then(async (data) => {
          updatePage(await readServerPage(data.page, owner));
        })
        .catch((error: unknown) => {
          console.debug('Background page refresh failed — using cached data', error);
        });
      return cached;
    }

    // First fetch — must await
    loading.value = true;
    try {
      const data = await (fresh
        ? pagesService.getPage(orgId, pageId, { fresh })
        : pagesService.getPage(orgId, pageId));
      const page = await readServerPage(data.page, owner);
      updatePage(page);
      fetchedPageIds.value.add(pageId);
      return page;
    } finally {
      loading.value = false;
    }
  }

  async function createPage(input: CreatePageInput): Promise<Page> {
    const orgId = getOrgId();
    loading.value = true;
    try {
      const data = await pagesService.createPage(orgId, input);
      // Optimistic insert into local tree
      pages.value.set(data.page.id, data.page);
      pageTree.value = insertIntoTree(pageTree.value, data.page, input.parentId ?? null);
      return data.page;
    } finally {
      loading.value = false;
    }
  }

  async function createCanvas(parentId?: string | null): Promise<Page> {
    return createPage({ title: 'Untitled Canvas', type: 'canvas', parentId: parentId ?? null });
  }

  /** Put a changed page in the map, the tree and the favourites. */
  function applyPage(page: Page): void {
    updatePage(page);
    const favIndex = favorites.value.findIndex((f) => f.pageId === page.id);
    if (favIndex !== -1) {
      favorites.value[favIndex] = { ...favorites.value[favIndex]!, page };
    }
  }

  async function updatePageData(pageId: string, input: UpdatePageInput): Promise<Page> {
    // All read before the first await: a logout or lock during the request
    // must not let the change land in a new database
    const orgId = getOrgId();
    const userId = useAuthStore().user?.id;
    const epoch = localWriteEpoch();
    const send = async (options?: { timeoutMs: number }) => {
      const data = await sendUpdate(orgId, input, (sealed) =>
        pagesService.updatePage(orgId, pageId, sealed, ...(options ? [options] : []))
      );
      const decrypted = await decryptPageContent(data.page);
      applyPage(decrypted);
      return decrypted;
    };
    if (!userId || !isPagePatch(input)) return send();
    return saveOrQueuePatch({ userId, orgId, pageId, patch: pagePatchOf(input), epoch }, () =>
      send({ timeoutMs: PAGE_PATCH_TIMEOUT_MS })
    );
  }

  // ===========================================
  // OFFLINE TITLE AND ICON CHANGES
  // ===========================================

  interface PatchSave {
    userId: string;
    orgId: string;
    pageId: string;
    patch: PagePatch;
    epoch: number;
  }

  /** Send a title or icon change; with no network or over the rate limit, keep it for later. */
  function saveOrQueuePatch(save: PatchSave, send: () => Promise<Page>): Promise<Page> {
    const { userId, orgId, pageId, patch, epoch } = save;
    const local = pages.value.get(pageId);
    return withPageOutboxLock(userId, async () => {
      let saved: Page;
      try {
        saved = await send();
      } catch (error) {
        if (!canSaveLater(error) || !local) throw error;
        if (!(await queuePagePatch(userId, orgId, pageId, patch, epoch))) throw error;
        const changed = { ...(pages.value.get(pageId) ?? local), ...patch };
        // Not in the map: the user is in another workspace now
        if (pages.value.has(pageId)) applyPage(changed);
        await refreshPageOutboxCount(userId);
        if (navigator.onLine) outboxBackoff.schedule();
        return changed;
      }
      try {
        await discardPagePatchFields(userId, orgId, pageId, patch, epoch);
        await refreshPageOutboxCount(userId);
      } catch (error) {
        // The server has the change: the save did not fail
        console.warn('Failed to clear the queued page change:', error);
      }
      return saved;
    });
  }

  async function refreshPageOutboxCount(userId: string): Promise<void> {
    const { length } = await listPagePatches(userId);
    if (useAuthStore().user?.id === userId) pendingPagePatches.value = length;
  }

  /** Show the server answers of the current workspace and report the refusals. */
  async function applyReplay(userId: string, result: PageReplayResult): Promise<void> {
    if (result.dropped.length > 0) {
      useToast().warning(i18n.global.t('offline.pageChangesDropped', result.dropped.length));
    }
    for (const { entry, page } of result.sent) {
      const owner = cacheOwner();
      if (owner?.userId !== userId || owner.orgId !== entry.orgId) continue;
      const readable = await readServerPage(page, owner);
      if (cacheOwner()?.key === owner.key) applyPage(readable);
    }
  }

  async function runPageOutboxSync(): Promise<void> {
    const userId = useAuthStore().user?.id;
    if (!userId) {
      outboxBackoff.cancel();
      pendingPagePatches.value = 0;
      return;
    }
    await refreshPageOutboxCount(userId);
    if (!navigator.onLine) return;
    const result = await replayPagePatches(userId, localWriteEpoch(), (done) =>
      applyReplay(userId, done)
    );
    await refreshPageOutboxCount(userId);
    // Stopped, or changed while it was sent: try again later
    if (result.stopped || pendingPagePatches.value > 0) outboxBackoff.schedule();
    else outboxBackoff.cancel();
  }

  /** Send the queued title and icon changes. One run at a time. */
  function syncPageOutbox(): Promise<void> {
    outboxSync ??= runPageOutboxSync().finally(() => {
      outboxSync = null;
    });
    return outboxSync;
  }

  function requestPageOutboxSync(): void {
    syncPageOutbox().catch((error: unknown) => {
      console.error('Failed to send the offline page changes:', error);
      outboxBackoff.schedule();
    });
  }

  async function trashPage(pageId: string): Promise<void> {
    const orgId = getOrgId();
    await pagesService.trashPage(orgId, pageId);
    // Optimistic remove from local tree
    removePage(pageId);
    // Remove from favorites
    favorites.value = favorites.value.filter((f) => f.pageId !== pageId);
  }

  // ===========================================
  // API ACTIONS - HIERARCHY
  // ===========================================

  async function movePage(pageId: string, input: MovePageInput): Promise<Page> {
    const orgId = getOrgId();
    const data = await pagesService.movePage(orgId, pageId, input);
    // Optimistic: remove from old position, insert at new position
    pageTree.value = removePageFromTree(pageTree.value, pageId);
    pages.value.set(data.page.id, data.page);
    pageTree.value = insertIntoTree(pageTree.value, data.page, input.parentId ?? null);
    return data.page;
  }

  async function fetchAncestors(pageId: string): Promise<Page[]> {
    const orgId = getOrgId();
    const data = await pagesService.getAncestors(orgId, pageId);
    ancestors.value = data.ancestors;
    return data.ancestors;
  }

  async function duplicatePage(pageId: string): Promise<Page> {
    const orgId = getOrgId();
    loading.value = true;
    try {
      const data = await pagesService.duplicatePage(orgId, pageId);
      // The copy carries the stored text: ciphertext in an encrypted workspace
      const page = await decryptPageContent(data.page);
      // Optimistic insert into local tree
      pages.value.set(page.id, page);
      pageTree.value = insertIntoTree(pageTree.value, page, page.parentId);
      return page;
    } finally {
      loading.value = false;
    }
  }

  // ===========================================
  // API ACTIONS - FAVORITES
  // ===========================================

  /** Cache first, then network, as fetchPageTree(). */
  async function fetchFavorites(): Promise<void> {
    const orgId = getOrgId();
    const owner = cacheOwner();
    const request = ++favoritesRequest;
    favoritesLoading.value = true;
    try {
      if (owner && favoritesOwner.value !== owner.key) {
        const cached = await loadFavoritesSnapshot(owner.userId, owner.orgId).catch(() => null);
        const patches = await queuedPatches(owner);
        if (cached && request === favoritesRequest && cacheOwner()?.key === owner.key) {
          favorites.value = favoritesWithQueued(cached, patches);
          favoritesOwner.value = owner.key;
        }
      }
      try {
        const data = await pagesService.getFavorites(orgId);
        const patches = await queuedPatches(owner);
        if (request !== favoritesRequest) return;
        favoritesOwner.value = owner?.key ?? null;
        favorites.value = favoritesWithQueued(data.favorites, patches);
      } catch (error) {
        if (isNetworkError(error) && owner && favoritesOwner.value === owner.key) return;
        throw error;
      }
    } finally {
      if (request === favoritesRequest) favoritesLoading.value = false;
    }
  }

  async function toggleFavorite(pageId: string): Promise<void> {
    const orgId = getOrgId();
    const existingFav = favorites.value.find((f) => f.pageId === pageId);

    if (existingFav) {
      // Remove from favorites
      await pagesService.removeFavorite(orgId, pageId);
      favorites.value = favorites.value.filter((f) => f.pageId !== pageId);
    } else {
      // Add to favorites
      const page = pages.value.get(pageId);
      if (!page) {
        throw new Error('Page not found');
      }
      const data = await pagesService.addFavorite(orgId, pageId);
      favorites.value.push({ ...data.favorite, page });
    }
  }

  async function reorderFavorites(orderedIds: string[]): Promise<void> {
    const orgId = getOrgId();
    await pagesService.reorderFavorites(orgId, orderedIds);
    // Reorder local state
    const reordered: FavoriteWithPage[] = [];
    for (const id of orderedIds) {
      const fav = favorites.value.find((f) => f.id === id);
      if (fav) {
        reordered.push(fav);
      }
    }
    favorites.value = reordered;
  }

  // ===========================================
  // API ACTIONS - TRASH
  // ===========================================

  async function fetchTrashedPages(): Promise<void> {
    const orgId = getOrgId();
    trashLoading.value = true;
    try {
      const data = await pagesService.getTrashedPages(orgId);
      trashedPages.value = data.pages;
    } finally {
      trashLoading.value = false;
    }
  }

  async function restorePage(pageId: string): Promise<Page> {
    const orgId = getOrgId();
    const data = await pagesService.restorePage(orgId, pageId);
    // Remove from trash list
    trashedPages.value = trashedPages.value.filter((p) => p.id !== pageId);
    // Refresh page tree
    await fetchPageTree();
    return data.page;
  }

  async function permanentlyDeletePage(pageId: string): Promise<void> {
    const orgId = getOrgId();
    await pagesService.permanentlyDeletePage(orgId, pageId);
    trashedPages.value = trashedPages.value.filter((p) => p.id !== pageId);
  }

  // ===========================================
  // RESET
  // ===========================================

  function reset() {
    pages.value.clear();
    pageTree.value = [];
    currentPageId.value = null;
    ancestors.value = [];
    favorites.value = [];
    trashedPages.value = [];
    expandedPageIds.value.clear();
    fetchedPageIds.value.clear();
    treeOwner.value = null;
    favoritesOwner.value = null;
    treeRequest++;
    favoritesRequest++;
    outboxBackoff.cancel();
    pendingPagePatches.value = 0;
  }

  return {
    // State
    pages,
    pageTree,
    currentPageId,
    ancestors,
    favorites,
    trashedPages,
    expandedPageIds,
    loading,
    favoritesLoading,
    trashLoading,
    // Getters
    currentPage,
    rootPages,
    isFavorite,
    favoritePages,
    // Basic Actions
    setPages,
    setPageTree,
    setCurrentPage,
    updatePage,
    removePage,
    toggleExpanded,
    expandToPage,
    hasPageContent,
    isCiphertext,
    // API Actions - CRUD
    fetchPageTree,
    fetchPage,
    createPage,
    createCanvas,
    updatePageData,
    trashPage,
    // Offline title and icon changes
    pendingPagePatches,
    syncPageOutbox,
    // API Actions - Hierarchy
    movePage,
    fetchAncestors,
    duplicatePage,
    // API Actions - Favorites
    fetchFavorites,
    toggleFavorite,
    reorderFavorites,
    // API Actions - Trash
    fetchTrashedPages,
    restorePage,
    permanentlyDeletePage,
    // Reset
    reset,
  };
});
