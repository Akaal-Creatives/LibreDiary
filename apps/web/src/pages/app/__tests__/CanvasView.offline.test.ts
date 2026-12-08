import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Organization, Page, PageWithChildren, User } from '@librediary/shared';

interface ProviderOptions {
  name: string;
  document: Y.Doc;
  onSynced: (event: { state: boolean }) => void;
}

/** The fake provider connects to nothing until a test calls reconnect(). */
const providers = vi.hoisted(() => [] as unknown[]);

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: vi.fn().mockImplementation(function (
    this: { destroy: () => void },
    options: unknown
  ) {
    providers.push(options);
    this.destroy = () => undefined;
  }),
}));

vi.mock('@/services/pages.service', () => ({
  pagesService: {
    getPageTree: vi.fn(),
    getFavorites: vi.fn(),
    getPage: vi.fn(),
    updatePage: vi.fn(),
  },
}));

vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/canvas/CanvasToolbar.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/canvas/WhiteboardCanvas.vue', () => ({
  default: {
    name: 'WhiteboardCanvas',
    props: ['elements', 'activeTool'],
    emits: ['addElement', 'updateElement', 'deleteElement'],
    template: '<div class="stub-whiteboard">{{ Object.keys(elements).sort().join(",") }}</div>',
  },
}));

import CanvasView from '../CanvasView.vue';
import { useAuthStore, useOfflineStore, usePagesStore } from '@/stores';
import { pagesService } from '@/services/pages.service';
import { ApiError } from '@/services/api';
import { closeLocalDb } from '@/services/local-db';
import { isLocalDocOpen } from '@/services/local-ydoc';

const offline = () => new ApiError('NETWORK_ERROR', 'Unable to reach the server');

const canvas = (id: string, title: string) =>
  ({
    id,
    title,
    type: 'canvas',
    syncState: 'SYNCED',
    yjsLineage: 'L1',
    htmlContent: '',
    parentId: null,
    position: 0,
    children: [],
  }) as unknown as PageWithChildren;

const element = (id: string) => ({ id, type: 'rectangle', x: 0, y: 0 });

function signIn() {
  const auth = useAuthStore();
  auth.user = { id: 'user-1' } as User;
  auth.organizations = [{ id: 'org-1', isEncrypted: false } as Organization];
  auth.currentOrganizationId = 'org-1';
}

/** A fresh app, as after a reload. */
function reload() {
  setActivePinia(createPinia());
  signIn();
}

function goOnline() {
  vi.mocked(pagesService.getPageTree).mockResolvedValue({
    pages: [canvas('c1', 'Roadmap'), canvas('c2', 'Second')],
  });
  vi.mocked(pagesService.getPage).mockImplementation(async (_org, id) => ({
    page: { ...canvas(id, 'Roadmap'), syncState: 'SYNCED', yjsLineage: 'L1' } as Page,
  }));
}

function goOffline() {
  vi.mocked(pagesService.getPageTree).mockRejectedValue(offline());
  vi.mocked(pagesService.getPage).mockRejectedValue(offline());
  vi.mocked(pagesService.updatePage).mockRejectedValue(offline());
}

const lastProvider = () => providers.at(-1) as ProviderOptions;

/** What a (re)connect does: both sides get the other side's changes. */
function reconnect(server: Y.Doc) {
  const { document, onSynced } = lastProvider();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(document));
  Y.applyUpdate(document, Y.encodeStateAsUpdate(server));
  onSynced({ state: true });
}

let wrapper: VueWrapper | null = null;

async function open(canvasId = 'c1') {
  const view = mount(CanvasView, { props: { canvasId } });
  wrapper = view;
  await vi.waitFor(() => expect(isLocalDocOpen('org-1', canvasId)).toBe(true));
  await flushPromises();
  return view;
}

const providerNames = () => (providers as ProviderOptions[]).map((provider) => provider.name);

async function close() {
  wrapper?.unmount();
  wrapper = null;
  await vi.waitFor(() => expect(isLocalDocOpen('org-1', 'c1')).toBe(false));
}

/** Open c1 online once, with one element on the server. */
async function visitOnline(): Promise<Y.Doc> {
  const server = new Y.Doc();
  server.getMap('canvas-elements').set('e1', element('e1'));
  goOnline();
  await usePagesStore().fetchPageTree();
  await open();
  await vi.waitFor(() => expect(providers.length).toBeGreaterThan(0));
  reconnect(server);
  await flushPromises();
  await close();
  return server;
}

describe('CanvasView offline', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubEnv('VITE_API_URL', 'http://localhost:3000');
    vi.mocked(pagesService.getFavorites).mockResolvedValue({ favorites: [] });
    providers.length = 0;
    reload();
  });

  afterEach(async () => {
    await close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await closeLocalDb();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('opens after a reload with its elements and its queued title', async () => {
    await visitOnline();
    goOffline();
    reload();
    await usePagesStore().fetchPageTree();
    await usePagesStore().updatePageData('c1', { title: 'Renamed offline' });
    reload();
    await usePagesStore().fetchPageTree();

    const view = await open();

    await vi.waitFor(() => expect(view.find('.stub-whiteboard').text()).toBe('e1'));
    expect(view.find('.canvas-title').text()).toBe('Renamed offline');
    expect(view.find('.canvas-error').exists()).toBe(false);
  });

  it('takes the title from a tree that loads after the page fetch failed', async () => {
    await visitOnline();
    goOffline();
    reload();

    const view = await open();
    await usePagesStore().fetchPageTree();

    await vi.waitFor(() => expect(view.find('.canvas-title').text()).toBe('Roadmap'));
  });

  it('says that a canvas never opened on this device is not available', async () => {
    goOnline();
    await usePagesStore().fetchPageTree();
    goOffline();

    const view = await open();

    await vi.waitFor(() =>
      expect(view.find('.canvas-error').text()).toContain('This page is not available offline')
    );
    expect(view.find('.stub-whiteboard').exists()).toBe(false);
  });

  it('keeps edits made offline and sends them after the reconnect', async () => {
    const server = await visitOnline();
    goOffline();
    reload();
    // The tree of the cached snapshot names the history of each copy
    await usePagesStore().fetchPageTree();
    const view = await open();
    await vi.waitFor(() => expect(view.find('.stub-whiteboard').exists()).toBe(true));
    view.findComponent({ name: 'WhiteboardCanvas' }).vm.$emit('addElement', element('e2'));
    await flushPromises();
    await close();
    expect(server.getMap('canvas-elements').has('e2')).toBe(false);

    reload();
    await usePagesStore().fetchPageTree();
    const again = await open();
    await vi.waitFor(() => expect(again.find('.stub-whiteboard').text()).toBe('e1,e2'));
    // Offline, with no fetched state, there is no provider
    const before = providers.length;
    goOnline();
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(providers.length).toBeGreaterThan(before));
    reconnect(server);

    expect([...server.getMap('canvas-elements').keys()].sort()).toEqual(['e1', 'e2']);
  });

  it('counts the canvas copy in the offline cache and can keep it offline', async () => {
    await visitOnline();
    const store = useOfflineStore();
    await store.refresh();
    const record = store.records.find((r) => r.pageId === 'c1');
    // More than the 2 bytes of an empty document
    expect(record?.bytes).toBeGreaterThan(2);

    vi.stubGlobal('navigator', { onLine: false });

    await expect(store.toggleKeep('c1')).resolves.toBe(true);
    expect(store.keptPageIds.has('c1')).toBe(true);
  });

  it('carries nothing over to a next canvas that fails to load offline', async () => {
    await visitOnline();
    goOffline();
    reload();
    await usePagesStore().fetchPageTree();
    const view = await open();
    await vi.waitFor(() => expect(view.find('.stub-whiteboard').text()).toBe('e1'));
    vi.mocked(pagesService.updatePage).mockClear();

    await view.setProps({ canvasId: 'c2' });
    await vi.waitFor(() =>
      expect(view.find('.canvas-error').text()).toContain('This page is not available offline')
    );

    expect(providerNames().some((name) => name.startsWith('org-1/c2'))).toBe(false);
    await close();
    expect(pagesService.updatePage).not.toHaveBeenCalled();
  });

  it('queues no title write when the heading of an offline canvas loses the focus unchanged', async () => {
    await visitOnline();
    goOffline();
    reload();
    await usePagesStore().fetchPageTree();
    const view = await open();
    await vi.waitFor(() => expect(view.find('.canvas-title').text()).toBe('Roadmap'));
    const save = vi.spyOn(usePagesStore(), 'updatePageData');

    await view.find('.canvas-title').trigger('blur');
    await close();

    // A stale title in the outbox would undo a rename made on another device
    expect(save).not.toHaveBeenCalled();
  });

  it('queues the title of an offline canvas when the text in the heading changed', async () => {
    await visitOnline();
    goOffline();
    reload();
    await usePagesStore().fetchPageTree();
    const view = await open();
    await vi.waitFor(() => expect(view.find('.canvas-title').text()).toBe('Roadmap'));
    const save = vi.spyOn(usePagesStore(), 'updatePageData');

    (view.find('.canvas-title').element as HTMLElement).textContent = '  Plans  ';
    await view.find('.canvas-title').trigger('blur');
    await close();

    expect(save).toHaveBeenCalledWith('c1', { title: 'Plans' });
  });

  it('connects to the next canvas when the user switches', async () => {
    goOnline();
    const view = await open();

    await view.setProps({ canvasId: 'c2' });

    await vi.waitFor(() => expect(lastProvider().name).toBe('org-1/c2/L1'));
  });

  it.each(['LEGACY', 'NEEDS_CHOICE'])(
    'opens a %s canvas from the local copy, with no provider',
    async (syncState) => {
      goOnline();
      vi.mocked(pagesService.getPage).mockResolvedValue({
        page: { ...canvas('c1', 'Roadmap'), syncState, yjsLineage: null } as Page,
      });

      const view = await open();

      await vi.waitFor(() => expect(view.find('.stub-whiteboard').exists()).toBe(true));
      expect(providers).toEqual([]);
      expect(view.find('.canvas-error').exists()).toBe(false);
    }
  );
});
