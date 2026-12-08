// @vitest-environment jsdom
// A live page opened with no network: it can be edited from its own copy, only when this
// device kept it in sync once and the member could edit it then. Every other page is read-only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { ref, shallowRef, defineComponent } from 'vue';
import * as Y from 'yjs';

const mockPagesStore = vi.hoisted(() => ({
  fetchPage: vi.fn(),
  setCurrentPage: vi.fn(),
  expandToPage: vi.fn(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  currentPage: null as any,
  updatePageData: vi.fn(),
  trashPage: vi.fn(),
  hasPageContent: vi.fn().mockReturnValue(false),
  isCiphertext: vi.fn().mockReturnValue(false),
  pages: new Map<string, { title: string; syncState?: string; yjsLineage?: string }>(),
}));

const routerPush = vi.hoisted(() => vi.fn());

const mockAuthStore = vi.hoisted(() => ({
  expireSession: vi.fn(),
  currentOrganizationId: 'org-1',
  currentOrganization: { id: 'org-1', isEncrypted: false },
  user: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let collab: Record<string, any>;
let collabOptions: {
  onAuthenticationFailed?: (reason: string) => void;
  openLocal?: (doc: Y.Doc, name: string) => Promise<unknown>;
} = {};

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: routerPush,
    replace: vi.fn(),
    currentRoute: { value: { fullPath: '/app/pages/page-1' } },
  }),
  useRoute: () => ({ params: { pageId: 'page-1' } }),
}));

vi.mock('@/stores', () => ({
  usePagesStore: () => mockPagesStore,
  useSyncStore: () => ({
    startOperation: vi.fn(),
    markSaving: vi.fn(),
    markSaved: vi.fn(),
    markError: vi.fn(),
  }),
  useAuthStore: () => mockAuthStore,
}));

vi.mock('@/composables', () => ({
  useCollaboration: (options: typeof collabOptions) => {
    collabOptions = options;
    return collab;
  },
  useMarkdownExport: () => ({ downloadAsMarkdown: vi.fn(), importFromFile: vi.fn() }),
}));

vi.mock('@/components/editor', () => ({
  TiptapEditor: defineComponent({
    name: 'TiptapEditor',
    template: '<div class="stub-tiptap-editor" />',
  }),
  AiBubbleMenu: { name: 'AiBubbleMenu', template: '<div />', props: ['editor'] },
}));

vi.mock('@/services/comments.service', () => ({
  commentsService: { getCommentCount: vi.fn().mockResolvedValue(0) },
}));

// Mocked, not only stubbed: the lazy import must not outlive the test environment
vi.mock('@/components/CommentsPanel.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/EmojiPicker.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/PageCoverImage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/skeletons/EditorSkeleton.vue', () => ({ default: { template: '<div />' } }));

import PageView from '../PageView.vue';
import { ApiError } from '@/services/api';
import { closeLocalDb } from '@/services/local-db';
import { openLocalDoc } from '@/services/local-ydoc';
import { writeBase } from '@/services/offline-base';

function mountPage(pageId = 'page-1') {
  return mount(PageView, {
    props: { pageId },
    global: {
      stubs: {
        Teleport: true,
        ShareModal: true,
        VersionHistoryModal: true,
        CommentsPanel: true,
      },
    },
  });
}

const target = {
  userId: 'user-1',
  orgId: 'org-1',
  pageId: 'page-1',
  lineage: 'L1',
  cipher: null,
};

/** Let the local database answer: it takes more turns than a flush of promises. */
async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await flushPromises();
}

async function keepCopy(withBase: boolean, canEdit = true) {
  const doc = new Y.Doc();
  const copy = await openLocalDoc(doc, target);
  const para = new Y.XmlElement('paragraph');
  para.insert(0, [new Y.XmlText('Kept on this device')]);
  doc.getXmlFragment('default').insert(0, [para]);
  await copy.destroy();
  if (withBase) await writeBase(target, Y.encodeStateAsUpdate(doc), canEdit);
}

describe('PageView — a live page opened with no network', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.clearAllMocks();
    setActivePinia(createPinia());
    collab = {
      isConnected: ref(false),
      isSynced: ref(false),
      isLocalLoaded: ref(true),
      sessionExpired: ref(false),
      isReadOnly: ref(false),
      connectionError: ref<string | null>(null),
      connectedUsers: ref([]),
      ydoc: shallowRef<Y.Doc | null>(new Y.Doc()),
      provider: shallowRef(null),
      disconnect: vi.fn(),
    };
    mockAuthStore.currentOrganization = { id: 'org-1', isEncrypted: false };
    mockPagesStore.fetchPage.mockRejectedValue(
      new ApiError('NETWORK_ERROR', 'Unable to reach the server')
    );
    mockPagesStore.pages.set('page-1', { title: 'Live', syncState: 'SYNCED', yjsLineage: 'L1' });
  });

  afterEach(async () => {
    mockPagesStore.pages.clear();
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  it('opens for editing from the copy of its history, and may sync later', async () => {
    await keepCopy(true);
    const wrapper = mountPage();
    await flushPromises();

    // The local database answers in later turns than a flush of promises
    await vi.waitFor(() => expect(wrapper.find('.stub-tiptap-editor').exists()).toBe(true));
    expect(wrapper.find('.held-text').exists()).toBe(false);
    // Not shown only: the member can type in it
    expect(wrapper.findComponent({ name: 'TiptapEditor' }).attributes('editable')).toBe('true');
    // The page syncs when the check allows it: the history is set, and the gate is wired in
    expect((collabOptions as { syncLineage?: () => string | null }).syncLineage?.()).toBe('L1');
    expect(typeof (collabOptions as { gate?: unknown }).gate).toBe('function');
  });

  it('stays read-only when this device never had the page in sync (no base)', async () => {
    await keepCopy(false);
    const wrapper = mountPage();
    await flushPromises();

    await settle();
    expect(wrapper.find('.stub-tiptap-editor').exists()).toBe(false);
    expect((collabOptions as { syncLineage?: () => string | null }).syncLineage?.()).toBeNull();
  });

  it('stays read-only when the member could not edit the page at its last sync', async () => {
    await keepCopy(true, false);
    const wrapper = mountPage();
    await settle();

    expect(wrapper.find('.stub-tiptap-editor').exists()).toBe(false);
  });

  it('stays read-only when the copy of its history is not on this device', async () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'x');
    await writeBase(target, Y.encodeStateAsUpdate(doc), true);
    const wrapper = mountPage();
    await settle();

    expect(wrapper.find('.stub-tiptap-editor').exists()).toBe(false);
  });

  it('stays read-only for a page that is not live, as before', async () => {
    mockPagesStore.pages.set('page-1', { title: 'Old', syncState: 'LEGACY' });
    await keepCopy(true);
    const wrapper = mountPage();
    await settle();

    expect(wrapper.find('.stub-tiptap-editor').exists()).toBe(false);
  });

  it('stays read-only in a locked encrypted workspace', async () => {
    await keepCopy(true);
    mockAuthStore.currentOrganization = { id: 'org-1', isEncrypted: true };
    const wrapper = mountPage();
    await settle();

    expect(wrapper.find('.stub-tiptap-editor').exists()).toBe(false);
  });
});
