import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import type { Page, PageWithChildren } from '@librediary/shared';
import { pagesService } from '@/services';
import type { CreatePageInput, UpdatePageInput, MovePageInput, FavoriteWithPage } from '@/services';
import { useAuthStore } from './auth';
import { useEncryption } from '@/composables/useEncryption';
import { currentWorkspaceKey, WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { ApiError } from '@/services/api';
import {
  loadFavoritesSnapshot,
  loadTreeSnapshot,
  saveFavoritesSnapshot,
  saveTreeSnapshot,
} from '@/services/offline-cache';

/** `{userId}/{orgId}`: whose workspace a tree or favourites list belongs to. */
type CacheOwner = { userId: string; orgId: string; key: string };

function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'NETWORK_ERROR';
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

    const state = await currentWorkspaceKey();
    if (state.kind === 'locked') lockedPageIds.value.add(page.id);
    else lockedPageIds.value.delete(page.id);
    // Plain or locked: return the page unchanged
    if (state.kind !== 'key') return page;

    const { decryptContent } = useEncryption();
    const decrypted = await decryptContent(page.htmlContent, state.key);
    return { ...page, htmlContent: decrypted };
  }

  /**
   * Encrypt htmlContent in an update payload if the workspace is encrypted.
   * Returns the input as-is if not encrypted or no htmlContent is present.
   * @throws WorkspaceLockedError when content would be sent unencrypted
   */
  async function encryptUpdateInput(input: UpdatePageInput): Promise<UpdatePageInput> {
    if (!input.htmlContent) return input;

    const state = await currentWorkspaceKey();
    switch (state.kind) {
      case 'plain':
        return input;
      case 'locked':
        throw new WorkspaceLockedError();
      case 'key': {
        const { encryptContent } = useEncryption();
        return { ...input, htmlContent: await encryptContent(input.htmlContent, state.key) };
      }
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
        if (cached && request === treeRequest && cacheOwner()?.key === owner.key) {
          setPageTree(cached);
          treeOwner.value = owner.key;
          loading.value = false;
        }
      }
      try {
        const data = await pagesService.getPageTree(orgId);
        if (request !== treeRequest) return;
        treeOwner.value = owner?.key ?? null;
        setPageTree(data.pages);
      } catch (error) {
        if (isNetworkError(error) && owner && treeOwner.value === owner.key) return;
        throw error;
      }
    } finally {
      if (request === treeRequest) loading.value = false;
    }
  }

  async function fetchPage(pageId: string): Promise<Page> {
    const orgId = getOrgId();
    const cached = pages.value.get(pageId);

    if (cached && fetchedPageIds.value.has(pageId) && !isCiphertext(pageId)) {
      // Background refresh — no loading state
      pagesService
        .getPage(orgId, pageId)
        .then(async (data) => {
          const decrypted = await decryptPageContent(data.page);
          updatePage(decrypted);
        })
        .catch((error: unknown) => {
          console.debug('Background page refresh failed — using cached data', error);
        });
      return cached;
    }

    // First fetch — must await
    loading.value = true;
    try {
      const data = await pagesService.getPage(orgId, pageId);
      const decrypted = await decryptPageContent(data.page);
      updatePage(decrypted);
      fetchedPageIds.value.add(pageId);
      return decrypted;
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

  async function updatePageData(pageId: string, input: UpdatePageInput): Promise<Page> {
    const orgId = getOrgId();
    const encryptedInput = await encryptUpdateInput(input);
    const data = await pagesService.updatePage(orgId, pageId, encryptedInput);
    const decrypted = await decryptPageContent(data.page);
    updatePage(decrypted);
    // Update in favorites if present
    const favIndex = favorites.value.findIndex((f) => f.pageId === pageId);
    if (favIndex !== -1) {
      favorites.value[favIndex] = { ...favorites.value[favIndex]!, page: decrypted };
    }
    return decrypted;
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
      // Optimistic insert into local tree
      pages.value.set(data.page.id, data.page);
      pageTree.value = insertIntoTree(pageTree.value, data.page, data.page.parentId);
      return data.page;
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
        if (cached && request === favoritesRequest && cacheOwner()?.key === owner.key) {
          favorites.value = cached;
          favoritesOwner.value = owner.key;
        }
      }
      try {
        const data = await pagesService.getFavorites(orgId);
        if (request !== favoritesRequest) return;
        favoritesOwner.value = owner?.key ?? null;
        favorites.value = data.favorites;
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
