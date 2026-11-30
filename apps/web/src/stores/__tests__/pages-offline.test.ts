import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { nextTick } from 'vue';
import { setActivePinia, createPinia } from 'pinia';
import type { PageWithChildren, User } from '@librediary/shared';
import { usePagesStore } from '../pages';
import { useAuthStore } from '../auth';
import { pagesService } from '@/services/pages.service';
import type { FavoriteWithPage } from '@/services/pages.service';
import { ApiError } from '@/services/api';
import { closeLocalDb, openLocalDb } from '@/services/local-db';
import { loadTreeSnapshot } from '@/services/offline-cache';

vi.mock('@/services/pages.service', () => ({
  pagesService: { getPageTree: vi.fn(), getFavorites: vi.fn() },
}));

const offline = () => new ApiError('NETWORK_ERROR', 'Unable to reach the server');

function node(id: string, title: string, children: PageWithChildren[] = []): PageWithChildren {
  return {
    id,
    title,
    htmlContent: `<p>body of ${id}</p>`,
    parentId: null,
    position: 0,
    children,
  } as unknown as PageWithChildren;
}

const serverTree = [node('p1', 'Plans', [node('p2', 'Week 1')])];

function signIn(userId = 'user-1', orgId = 'org-1') {
  const auth = useAuthStore();
  auth.user = { id: userId } as User;
  auth.currentOrganizationId = orgId;
}

/** Let the persist watch run and its IndexedDB write finish. */
async function flushPersist() {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('pages store offline navigation', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    setActivePinia(createPinia());
    vi.mocked(pagesService.getPageTree).mockReset();
    vi.mocked(pagesService.getFavorites).mockReset();
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  it('saves the fetched tree and shows it when the network is down', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    await usePagesStore().fetchPageTree();
    await flushPersist();

    // Reload: a fresh store, no network
    setActivePinia(createPinia());
    signIn();
    vi.mocked(pagesService.getPageTree).mockRejectedValueOnce(offline());
    const store = usePagesStore();

    await expect(store.fetchPageTree()).resolves.toBeUndefined();

    expect(store.pageTree.map((p) => p.title)).toEqual(['Plans']);
    expect(store.pageTree[0]!.children[0]!.title).toBe('Week 1');
    expect(store.pages.get('p2')?.title).toBe('Week 1');
    expect(store.loading).toBe(false);
  });

  it('never writes a page body to the cache', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    await usePagesStore().fetchPageTree();
    await flushPersist();

    const raw = JSON.stringify(await (await openLocalDb('user-1')).getAll('snapshots'));
    expect(raw).toContain('Week 1');
    expect(raw).not.toContain('body of');
  });

  it('still throws offline when there is no cached tree', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockRejectedValueOnce(offline());
    await expect(usePagesStore().fetchPageTree()).rejects.toBeInstanceOf(ApiError);
  });

  it('throws a server error even with a cached tree', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    await usePagesStore().fetchPageTree();
    await flushPersist();

    setActivePinia(createPinia());
    signIn();
    vi.mocked(pagesService.getPageTree).mockRejectedValueOnce(new ApiError('SERVER_ERROR', 'boom'));
    await expect(usePagesStore().fetchPageTree()).rejects.toThrow('boom');
  });

  it('replaces the cached tree with the network tree', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    await usePagesStore().fetchPageTree();
    await flushPersist();

    setActivePinia(createPinia());
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: [node('p9', 'Fresh')] });
    const store = usePagesStore();
    await store.fetchPageTree();
    await flushPersist();

    expect(store.pageTree.map((p) => p.title)).toEqual(['Fresh']);
    expect((await loadTreeSnapshot('user-1', 'org-1'))?.map((p) => p.title)).toEqual(['Fresh']);
  });

  it('keeps each workspace and user apart', async () => {
    signIn('user-1', 'org-1');
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    await usePagesStore().fetchPageTree();
    await flushPersist();

    // Same store, another workspace, offline: no tree from org-1
    signIn('user-1', 'org-2');
    vi.mocked(pagesService.getPageTree).mockRejectedValueOnce(offline());
    const store = usePagesStore();
    await expect(store.fetchPageTree()).rejects.toBeInstanceOf(ApiError);
    // The org-1 tree is still in memory: a change must not save it as org-2's
    store.removePage('p2');
    await flushPersist();

    expect(await loadTreeSnapshot('user-1', 'org-2')).toBeNull();
  });

  it('saves changes made after the fetch', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    const store = usePagesStore();
    await store.fetchPageTree();
    store.removePage('p2');
    await flushPersist();

    const cached = await loadTreeSnapshot('user-1', 'org-1');
    expect(cached?.[0]?.children).toEqual([]);
  });

  it('writes nothing once signed out', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    const store = usePagesStore();
    await store.fetchPageTree();
    await flushPersist();

    useAuthStore().user = null;
    store.removePage('p1');
    await flushPersist();

    const cached = await loadTreeSnapshot('user-1', 'org-1');
    expect(cached?.map((p) => p.title)).toEqual(['Plans']);
  });

  it('shows the cached favourites offline', async () => {
    signIn();
    const favorites = [
      { id: 'f1', pageId: 'p1', page: { id: 'p1', title: 'Plans', htmlContent: '<p>x</p>' } },
    ] as unknown as FavoriteWithPage[];
    vi.mocked(pagesService.getFavorites).mockResolvedValueOnce({ favorites });
    await usePagesStore().fetchFavorites();
    await flushPersist();

    setActivePinia(createPinia());
    signIn();
    vi.mocked(pagesService.getFavorites).mockRejectedValueOnce(offline());
    const store = usePagesStore();
    await store.fetchFavorites();

    expect(store.favorites.map((f) => f.page.title)).toEqual(['Plans']);
    expect(store.favorites[0]!.page.htmlContent).toBeUndefined();
  });
});
