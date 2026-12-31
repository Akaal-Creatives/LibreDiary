import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { nextTick, watch } from 'vue';
import { setActivePinia, createPinia } from 'pinia';
import type { Organization, Page, PageWithChildren, User } from '@librediary/shared';
import { usePagesStore } from '../pages';
import { useAuthStore } from '../auth';
import { pagesService } from '@/services/pages.service';
import type { FavoriteWithPage } from '@/services/pages.service';
import { ApiError } from '@/services/api';
import {
  closeLocalDb,
  invalidateLocalWrites,
  localWriteEpoch,
  openLocalDb,
} from '@/services/local-db';
import { PAGE_PATCH_TIMEOUT_MS, listPagePatches, queuePagePatch } from '@/services/page-offline';
import { wipeLocalData } from '@/services/local-wipe';
import { useEncryption } from '@/composables/useEncryption';
import { useUploadsStore } from '../uploads';
import type { UploadOutboxEntry } from '@/services/upload-offline';
import { useSyncStore } from '../sync';
import { useTitleSave } from '@/composables/useTitleSave';
import { useToast } from '@/composables/useToast';
import { loadTreeSnapshot } from '@/services/offline-cache';

vi.mock('@/services/pages.service', () => ({
  pagesService: {
    getPageTree: vi.fn(),
    getFavorites: vi.fn(),
    getPage: vi.fn(),
    updatePage: vi.fn(),
  },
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

describe('pages store offline title and icon changes', () => {
  const update = vi.mocked(pagesService.updatePage);
  const page = (id: string, title: string, extra: Partial<Page> = {}) =>
    ({ ...node(id, title), ...extra }) as unknown as Page;

  async function loadedStore() {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValue({ pages: serverTree });
    const store = usePagesStore();
    await store.fetchPageTree();
    await flushPersist();
    return store;
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    setActivePinia(createPinia());
    vi.mocked(pagesService.getPageTree).mockReset();
    vi.mocked(pagesService.getFavorites).mockReset();
    vi.mocked(pagesService.getPage).mockReset();
    update.mockReset();
  });

  afterEach(async () => {
    usePagesStore().reset();
    await closeLocalDb();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps an offline title, counts it and sends it once on sync', async () => {
    const store = await loadedStore();
    store.favorites = [
      { id: 'f1', pageId: 'p1', page: page('p1', 'Plans') },
    ] as unknown as FavoriteWithPage[];
    const before = useSyncStore().pendingCount;
    update.mockRejectedValue(offline());

    const saved = await store.updatePageData('p1', { title: 'Renamed' });
    await store.updatePageData('p1', { icon: '🌱' });
    await flushPersist();

    expect(saved.title).toBe('Renamed');
    expect(store.pageTree[0]!.title).toBe('Renamed');
    expect(store.pageTree[0]!.children).toHaveLength(1);
    expect(store.favorites[0]!.page.title).toBe('Renamed');
    const snapshot = await loadTreeSnapshot('user-1', 'org-1');
    expect(snapshot?.[0]).toMatchObject({ title: 'Renamed', icon: '🌱' });
    expect(useSyncStore().pendingCount).toBe(before + 1);

    update.mockReset().mockResolvedValue({ page: page('p1', 'Renamed', { icon: '🌱' }) });
    await store.syncPageOutbox();
    await store.syncPageOutbox();

    expect(update.mock.calls).toEqual([
      ['org-1', 'p1', { title: 'Renamed', icon: '🌱' }, expect.anything()],
    ]);
    expect(useSyncStore().pendingCount).toBe(before);
    expect(await listPagePatches('user-1')).toEqual([]);
  });

  it('keeps a title that the rate limit refused, does not show it as saved, and sends it later', async () => {
    const store = await loadedStore();
    const { saveTitleLater, flushTitle } = useTitleSave(vi.fn());
    const syncStore = useSyncStore();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    update.mockRejectedValue(new ApiError('RATE_LIMIT_EXCEEDED', 'Too many requests'));

    saveTitleLater('p1', 'Renamed');
    await flushTitle();

    expect(store.pages.get('p1')?.title).toBe('Renamed');
    expect((await listPagePatches('user-1')).map((e) => e.patch)).toEqual([{ title: 'Renamed' }]);
    expect(syncStore.headerState).toBe('syncing');

    // No online event comes: the timer sends it
    update.mockReset().mockResolvedValue({ page: page('p1', 'Renamed') });
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect(await listPagePatches('user-1')).toEqual([]));

    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an htmlContent update', { htmlContent: '<p>x</p>' }, 'NETWORK_ERROR'],
    ['a title with content', { title: 'T', htmlContent: '<p>x</p>' }, 'NETWORK_ERROR'],
    ['a refused title', { title: 'T' }, 'FORBIDDEN'],
  ])('still rejects %s and queues nothing', async (_name, input, code) => {
    const store = await loadedStore();
    useAuthStore().organizations = [{ id: 'org-1', isEncrypted: false } as Organization];
    update.mockRejectedValue(new ApiError(code, 'no'));

    await expect(store.updatePageData('p1', input)).rejects.toMatchObject({ code });

    expect(await listPagePatches('user-1')).toEqual([]);
    expect(store.pendingPagePatches).toBe(0);
    expect(store.pages.get('p1')?.title).toBe('Plans');
  });

  it('puts a time limit on a direct title save, so it cannot hold the lock for ever', async () => {
    const store = await loadedStore();
    update.mockResolvedValue({ page: page('p1', 'T') });

    await store.updatePageData('p1', { title: 'T' });

    expect(update).toHaveBeenCalledWith(
      'org-1',
      'p1',
      { title: 'T' },
      { timeoutMs: PAGE_PATCH_TIMEOUT_MS }
    );
  });

  it('shows the replay answers while it still holds the lock', async () => {
    const store = await loadedStore();
    await queuePagePatch('user-1', 'org-1', 'p1', { title: 'A' }, localWriteEpoch());
    let held = false;
    const request = async (_name: string, run: () => Promise<unknown>) => {
      held = true;
      try {
        return await run();
      } finally {
        held = false;
      }
    };
    vi.stubGlobal('navigator', { onLine: true, locks: { request } });
    update.mockResolvedValue({ page: page('p1', 'A') });
    const heldAtChange: boolean[] = [];
    watch(
      () => store.pages.get('p1')?.title,
      () => heldAtChange.push(held),
      { flush: 'sync' }
    );

    await store.syncPageOutbox();

    expect(heldAtChange).toEqual([true]);
  });

  it.each([
    ['a logout', () => wipeLocalData('user-1')],
    ['an encryption lock', () => useEncryption().lock()],
  ])('forgets the pending counts after the wipe of %s', async (_name, wipe) => {
    const store = await loadedStore();
    update.mockRejectedValue(offline());
    await store.updatePageData('p1', { title: 'T' });
    const uploads = useUploadsStore();
    uploads.entries = [{ id: 'i1' } as UploadOutboxEntry];
    expect(useSyncStore().pendingCount).toBe(2);

    await wipe();

    expect(store.pendingPagePatches).toBe(0);
    expect(uploads.entries).toEqual([]);
    expect(useSyncStore().pendingCount).toBe(0);
  });

  it('keeps the icon when an offline update has an undefined icon', async () => {
    const store = await loadedStore();
    store.updatePage({ ...store.pages.get('p1')!, icon: '🌱' });
    update.mockRejectedValue(offline());

    const saved = await store.updatePageData('p1', { title: 'T', icon: undefined });

    expect(saved.icon).toBe('🌱');
    expect(store.pages.get('p1')?.icon).toBe('🌱');
  });

  it('lays no queued change of another workspace over the tree', async () => {
    signIn();
    await queuePagePatch('user-1', 'org-2', 'p1', { title: 'Other' }, localWriteEpoch());

    const store = await loadedStore();

    expect(store.pages.get('p1')?.title).toBe('Plans');
  });

  it('sends a change of another workspace without showing it here', async () => {
    const store = await loadedStore();
    await queuePagePatch('user-1', 'org-2', 'p7', { title: 'Other' }, localWriteEpoch());
    update.mockResolvedValue({ page: page('p7', 'Other') });

    await store.syncPageOutbox();

    expect(update).toHaveBeenCalledWith('org-2', 'p7', { title: 'Other' }, expect.anything());
    expect(store.pages.has('p7')).toBe(false);
  });

  it('still shows the server tree when the queue cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = await openLocalDb('user-1');
    vi.spyOn(db, 'getAll').mockRejectedValue(new Error('broken store'));

    const store = await loadedStore();

    expect(store.pageTree[0]!.title).toBe('Plans');
    expect(warn).toHaveBeenCalledWith('Failed to read the queued page changes:', expect.any(Error));
  });

  it('rejects when the page is not in memory', async () => {
    const store = await loadedStore();
    update.mockRejectedValue(offline());
    await expect(store.updatePageData('p9', { title: 'T' })).rejects.toBeInstanceOf(ApiError);
    expect(await listPagePatches('user-1')).toEqual([]);
  });

  it('queues nothing when a wipe ran while the PATCH was in flight', async () => {
    const store = await loadedStore();
    update.mockImplementation(async () => {
      invalidateLocalWrites();
      throw offline();
    });

    await expect(store.updatePageData('p1', { title: 'T' })).rejects.toBeInstanceOf(ApiError);
    expect(await listPagePatches('user-1')).toEqual([]);
  });

  it('does not let a queued title replace a newer one saved online', async () => {
    const store = await loadedStore();
    update.mockRejectedValueOnce(offline());
    await store.updatePageData('p1', { title: 'Old' });
    update.mockResolvedValue({ page: page('p1', 'New') });

    await store.updatePageData('p1', { title: 'New' });
    await store.syncPageOutbox();

    expect(update).toHaveBeenCalledTimes(2);
    expect(store.pendingPagePatches).toBe(0);
  });

  it('keeps the queued title over a tree, favourites and page refresh', async () => {
    const store = await loadedStore();
    update.mockRejectedValue(offline());
    await store.updatePageData('p2', { title: 'Queued' });

    await store.fetchPageTree();
    expect(store.pageTree[0]!.children[0]!.title).toBe('Queued');
    expect(store.pages.get('p2')?.title).toBe('Queued');

    vi.mocked(pagesService.getFavorites).mockResolvedValue({
      favorites: [
        { id: 'f2', pageId: 'p2', page: page('p2', 'Week 1') },
      ] as unknown as FavoriteWithPage[],
    });
    await store.fetchFavorites();
    expect(store.favorites[0]!.page.title).toBe('Queued');

    useAuthStore().organizations = [{ id: 'org-1', isEncrypted: false } as Organization];
    vi.mocked(pagesService.getPage).mockResolvedValue({ page: page('p2', 'Week 1') });
    expect((await store.fetchPage('p2')).title).toBe('Queued');
    // Second call: the background refresh
    await store.fetchPage('p2');
    await flushPersist();
    expect(store.pages.get('p2')?.title).toBe('Queued');
  });

  it('shows the queued title on a reload with no network', async () => {
    signIn();
    vi.mocked(pagesService.getPageTree).mockResolvedValueOnce({ pages: serverTree });
    await usePagesStore().fetchPageTree();
    await flushPersist();
    // Only the queue has the new title: the snapshot write did not finish
    await queuePagePatch('user-1', 'org-1', 'p1', { title: 'Queued' }, localWriteEpoch());

    setActivePinia(createPinia());
    signIn();
    vi.mocked(pagesService.getPageTree).mockRejectedValue(offline());
    const store = usePagesStore();
    await store.fetchPageTree();

    expect(store.pages.get('p1')?.title).toBe('Queued');
  });

  it('counts the queue after a reload with no network', async () => {
    signIn();
    await queuePagePatch('user-1', 'org-1', 'p1', { title: 'Q' }, localWriteEpoch());
    vi.stubGlobal('navigator', { onLine: false });
    const store = usePagesStore();

    await store.syncPageOutbox();

    expect(store.pendingPagePatches).toBe(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('shows one message for the refused changes', async () => {
    const store = await loadedStore();
    await queuePagePatch('user-1', 'org-1', 'p1', { title: 'A' }, localWriteEpoch());
    await queuePagePatch('user-1', 'org-1', 'p2', { title: 'B' }, localWriteEpoch());
    update.mockRejectedValue(new ApiError('PAGE_NOT_FOUND', 'gone'));

    await store.syncPageOutbox();

    const message = '2 page changes made offline could not be saved';
    expect(useToast().toasts.value.filter((t) => t.message === message)).toHaveLength(1);
    expect(store.pendingPagePatches).toBe(0);
  });

  it('never puts a locked workspace ciphertext in memory as readable content', async () => {
    const store = await loadedStore();
    useAuthStore().organizations = [{ id: 'org-1', isEncrypted: true } as Organization];
    await queuePagePatch('user-1', 'org-1', 'p1', { title: 'A' }, localWriteEpoch());
    update.mockResolvedValue({ page: page('p1', 'A', { htmlContent: 'cipher' }) });

    await store.syncPageOutbox();

    expect(store.isCiphertext('p1')).toBe(true);
  });

  it('tries a stopped replay again with a back-off', async () => {
    const store = await loadedStore();
    await queuePagePatch('user-1', 'org-1', 'p1', { title: 'A' }, localWriteEpoch());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    update.mockRejectedValueOnce(offline()).mockResolvedValue({ page: page('p1', 'A') });

    await store.syncPageOutbox();
    expect(store.pendingPagePatches).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(store.pendingPagePatches).toBe(0));
    expect(update).toHaveBeenCalledTimes(2);
  });
});
