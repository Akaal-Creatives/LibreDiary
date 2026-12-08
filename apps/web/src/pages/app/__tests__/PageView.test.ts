import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { ref } from 'vue';

// Hoist mocks so they are available before module imports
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
  pages: new Map<string, { title: string }>(),
}));

const mockSyncStore = vi.hoisted(() => ({
  startOperation: vi.fn(),
  markSaving: vi.fn(),
  markSaved: vi.fn(),
  markError: vi.fn(),
}));

const mockAuthStore = vi.hoisted(() => ({
  currentOrganizationId: 'org-1',
  user: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
}));

const mockOfflineStore = vi.hoisted(() => ({ refreshAfterClose: vi.fn() }));
const mockOpenCachedDoc = vi.hoisted(() => vi.fn());
const collab = vi.hoisted(() => ({
  openLocal: null as null | ((doc: unknown, name: string) => Promise<unknown>),
}));

vi.mock('@/services/offline-cache', () => ({ openCachedDoc: mockOpenCachedDoc }));

// Collaboration mock — refs are created in beforeEach after imports are resolved
let mockCollabRefs: {
  isConnected: ReturnType<typeof ref<boolean>>;
  isSynced: ReturnType<typeof ref<boolean>>;
  isLocalLoaded: ReturnType<typeof ref<boolean>>;
  sessionExpired: ReturnType<typeof ref<boolean>>;
  isConnecting: ReturnType<typeof ref<boolean>>;
  connectionError: ReturnType<typeof ref<string | null>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connectedUsers: ReturnType<typeof ref<any[]>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ydoc: ReturnType<typeof ref<any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  provider: ReturnType<typeof ref<any>>;
  isReadOnly: ReturnType<typeof ref<boolean>>;
  disconnect: ReturnType<typeof vi.fn>;
};

// These tests are about other behaviour: the page is never compared
vi.mock('@/services/page-adoption', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  adoptOnOpen: vi.fn().mockResolvedValue({ kind: 'skipped', reason: 'off' }),
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useRoute: () => ({ params: { pageId: 'page-1' } }),
}));

vi.mock('@/stores', () => ({
  usePagesStore: () => mockPagesStore,
  useSyncStore: () => mockSyncStore,
  useAuthStore: () => mockAuthStore,
  useOfflineStore: () => mockOfflineStore,
}));

vi.mock('@/composables', () => ({
  useCollaboration: (options: { openLocal: typeof collab.openLocal }) => {
    collab.openLocal = options.openLocal;
    return mockCollabRefs;
  },
  useMarkdownExport: () => ({
    exportAsMarkdown: vi.fn().mockReturnValue(''),
    importFromMarkdown: vi.fn(),
    downloadAsMarkdown: vi.fn(),
    importFromFile: vi.fn(),
  }),
}));

// Stub child components
vi.mock('@/components/editor', () => ({
  TiptapEditor: {
    name: 'TiptapEditor',
    template: '<div class="stub-tiptap-editor" />',
    props: [
      'modelValue',
      'placeholder',
      'collaborative',
      'ydoc',
      'provider',
      'providerSynced',
      'userName',
      'userColor',
    ],
    emits: ['update:modelValue'],
  },
  AiBubbleMenu: {
    name: 'AiBubbleMenu',
    template: '<div class="stub-ai-bubble-menu" />',
    props: ['editor'],
  },
}));

vi.mock('@/components/PageBreadcrumbs.vue', () => ({
  default: { name: 'PageBreadcrumbs', template: '<div class="stub-breadcrumbs" />' },
}));

vi.mock('@/components/EmojiPicker.vue', () => ({
  default: {
    name: 'EmojiPicker',
    template: '<div class="stub-emoji-picker" />',
    props: ['modelValue'],
    emits: ['update:modelValue', 'close'],
  },
}));

vi.mock('@/components/ShareModal.vue', () => ({
  default: {
    name: 'ShareModal',
    template: '<div class="stub-share-modal" />',
    props: ['pageId', 'pageTitle', 'isOpen'],
    emits: ['close', 'update'],
  },
}));

vi.mock('@/components/VersionHistoryModal.vue', () => ({
  default: {
    name: 'VersionHistoryModal',
    template: '<div class="stub-version-history" />',
    props: ['pageId', 'pageTitle', 'isOpen'],
    emits: ['close', 'restored'],
  },
}));

vi.mock('@/components/PageCoverImage.vue', () => ({
  default: {
    name: 'PageCoverImage',
    template: '<div class="stub-cover-image" />',
    props: ['coverUrl', 'pageId'],
    emits: ['update'],
  },
}));

vi.mock('@/components/CommentsPanel.vue', () => ({
  default: {
    name: 'CommentsPanel',
    template: '<div class="stub-comments-panel" />',
    props: ['pageId', 'isOpen'],
    emits: ['close', 'commentCountChange'],
  },
}));
vi.mock('@/components/skeletons/EditorSkeleton.vue', () => ({
  default: {
    name: 'EditorSkeleton',
    template: '<div class="stub-editor-skeleton" />',
  },
}));

import PageView from '../PageView.vue';
import { ApiError } from '@/services/api';
import { viewEpoch } from '@/composables/viewEpoch';
import { emulateBlurOnRemoval } from '@/test/blur-on-removal';
import { focusAndType } from '@/test/focus-title';

const defaultPageData = {
  title: 'Test Page',
  htmlContent: '<p>Hello</p>',
  icon: '📝',
};

function mountPage(pageId = 'page-1') {
  return mount(PageView, {
    props: { pageId },
    global: {
      stubs: {
        Teleport: true,
        ShareModal: { template: '<div class="stub-share-modal" />' },
        VersionHistoryModal: { template: '<div class="stub-version-history" />' },
        CommentsPanel: { template: '<div class="stub-comments-panel" />' },
      },
    },
  });
}

describe('PageView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());

    // Create fresh refs for each test
    mockCollabRefs = {
      isConnected: ref(false),
      isSynced: ref(true),
      isLocalLoaded: ref(true),
      sessionExpired: ref(false),
      isConnecting: ref(false),
      connectionError: ref<string | null>(null),
      connectedUsers: ref([]),
      ydoc: ref(null),
      provider: ref(null),
      isReadOnly: ref(false),
      disconnect: vi.fn(),
    };

    // Reset store defaults
    mockPagesStore.currentPage = {
      id: 'page-1',
      title: 'Test Page',
      icon: '📝',
      coverUrl: null,
      updatedAt: new Date().toISOString(),
    };
    mockPagesStore.fetchPage.mockResolvedValue({ ...defaultPageData });
    mockPagesStore.setCurrentPage.mockReset();
    mockPagesStore.expandToPage.mockReset();
    mockPagesStore.updatePageData.mockReset();
    mockPagesStore.trashPage.mockReset();
  });

  // ---- Loading State ----

  it('shows loading state initially', () => {
    mockPagesStore.fetchPage.mockReturnValue(new Promise(() => {}));

    const wrapper = mountPage();

    expect(wrapper.find('.page-loading').exists()).toBe(true);
  });

  it('shows skeleton loader when loading', () => {
    mockPagesStore.fetchPage.mockReturnValue(new Promise(() => {}));

    const wrapper = mountPage();

    expect(wrapper.find('.stub-editor-skeleton').exists()).toBe(true);
  });

  // ---- Error State ----

  it('shows error state when page load fails', async () => {
    mockPagesStore.fetchPage.mockRejectedValue(new Error('Network error'));

    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('.page-error').exists()).toBe(true);
    expect(wrapper.text()).toContain('Failed to load page');
  });

  it('shows retry button in error state', async () => {
    mockPagesStore.fetchPage.mockRejectedValue(new Error('Network error'));

    const wrapper = mountPage();
    await flushPromises();

    const retryBtn = wrapper.find('.error-retry');
    expect(retryBtn.exists()).toBe(true);
    expect(retryBtn.text()).toBe('Try again');
  });

  // ---- Page Content Display ----

  it('shows page title after load', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const title = wrapper.find('.page-title');
    expect(title.exists()).toBe(true);
    expect(title.text()).toBe('Test Page');
  });

  it('shows page icon (emoji) after load', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const icon = wrapper.find('.page-icon');
    expect(icon.exists()).toBe(true);
    expect(icon.text()).toBe('📝');
  });

  it('shows breadcrumbs component', async () => {
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('.page-breadcrumbs').exists()).toBe(true);
  });

  it('shows page content area after load', async () => {
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('.page-content').exists()).toBe(true);
    expect(wrapper.find('.page-body').exists()).toBe(true);
  });

  // ---- Header Action Buttons ----

  it('shows share button', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const shareBtn = wrapper.find('.share-btn');
    expect(shareBtn.exists()).toBe(true);
    expect(shareBtn.text()).toContain('Share');
  });

  it('shows version history button', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const headerActions = wrapper.find('.header-actions');
    const actionBtns = headerActions.findAll('.action-btn');
    const versionBtn = actionBtns.find((btn) => btn.attributes('title') === 'Version history');
    expect(versionBtn).toBeDefined();
  });

  it('shows comments button', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const commentsBtn = wrapper.find('.comments-btn');
    expect(commentsBtn.exists()).toBe(true);
    expect(commentsBtn.attributes('title')).toBe('Comments');
  });

  // ---- Store Calls on Mount ----

  it('calls fetchPage on mount with pageId prop', async () => {
    mountPage('page-42');
    await flushPromises();

    expect(mockPagesStore.fetchPage).toHaveBeenCalledWith('page-42', { fresh: true });
  });

  it('calls setCurrentPage on mount', async () => {
    mountPage('page-42');
    await flushPromises();

    expect(mockPagesStore.setCurrentPage).toHaveBeenCalledWith('page-42');
  });

  it('calls expandToPage after fetch', async () => {
    mountPage('page-42');
    await flushPromises();

    expect(mockPagesStore.expandToPage).toHaveBeenCalledWith('page-42');
  });

  // ---- Collaboration Error ----

  it('shows connection error when collaboration fails', async () => {
    mockCollabRefs.connectionError.value = 'WebSocket disconnected';

    const wrapper = mountPage();
    await flushPromises();

    const connectionError = wrapper.find('.connection-error');
    expect(connectionError.exists()).toBe(true);
    expect(connectionError.text()).toContain('WebSocket disconnected');
  });

  // ---- Remount after unlock ----

  it('on a remount, neither trashes a new page nor clears the current page', async () => {
    mockPagesStore.fetchPage.mockResolvedValue({ title: 'Untitled', htmlContent: null });
    const wrapper = mountPage();
    await flushPromises();
    mockPagesStore.setCurrentPage.mockClear();

    viewEpoch.value++;
    wrapper.unmount();
    await flushPromises();

    expect(mockPagesStore.trashPage).not.toHaveBeenCalled();
    expect(mockPagesStore.setCurrentPage).not.toHaveBeenCalled();
  });

  it('on a remount, never saves back content the user did not edit', async () => {
    // A locked workspace loads ciphertext: encrypting it again would destroy it
    mockPagesStore.isCiphertext.mockReturnValueOnce(true);
    mockPagesStore.fetchPage.mockResolvedValue({ title: 'Secret', htmlContent: 'CIPHERTEXT' });
    const wrapper = mountPage();
    await flushPromises();

    viewEpoch.value++;
    wrapper.unmount();
    await flushPromises();

    expect(mockPagesStore.updatePageData).not.toHaveBeenCalled();
  });

  it.each([
    ['leaving the page', async (w: ReturnType<typeof mountPage>) => w.unmount()],
    ['switching pages', (w: ReturnType<typeof mountPage>) => w.setProps({ pageId: 'page-2' })],
  ])('never saves back untouched ciphertext when %s', async (_name, leave) => {
    mockPagesStore.fetchPage.mockResolvedValue({ title: 'Secret', htmlContent: 'CIPHERTEXT' });
    mockPagesStore.isCiphertext.mockReturnValueOnce(true);
    const wrapper = mountPage();
    await flushPromises();

    await leave(wrapper);
    await flushPromises();

    expect(mockPagesStore.updatePageData).not.toHaveBeenCalled();
  });

  it.each([
    ['leaving the page', async (w: ReturnType<typeof mountPage>) => w.unmount()],
    ['switching pages', (w: ReturnType<typeof mountPage>) => w.setProps({ pageId: 'page-2' })],
  ])('never writes back content the user did not edit when %s', async (_name, leave) => {
    const wrapper = mountPage();
    await flushPromises();

    await leave(wrapper);
    await flushPromises();

    expect(mockPagesStore.updatePageData).not.toHaveBeenCalled();
  });

  it('opens the local copy so that its close updates the offline records', async () => {
    const copy = { key: 'org-1/page-1' };
    const wrapped = { key: 'org-1/page-1' };
    mockOpenCachedDoc.mockResolvedValue(copy);
    mockOfflineStore.refreshAfterClose.mockReturnValue(wrapped);
    Object.assign(mockAuthStore, { currentOrganization: { id: 'org-1', isEncrypted: false } });
    const wrapper = mountPage();

    await expect(collab.openLocal!({}, 'org-1/page-1')).resolves.toBe(wrapped);

    expect(mockOfflineStore.refreshAfterClose).toHaveBeenCalledWith(copy);
    wrapper.unmount();
    delete (mockAuthStore as { currentOrganization?: unknown }).currentOrganization;
  });

  // ---- Pending title on leave (GitHub #396) ----

  describe('pending title', () => {
    afterEach(() => {
      vi.useRealTimers();
      document.body.innerHTML = '';
    });

    async function typeTitle(wrapper: ReturnType<typeof mountPage>, title: string) {
      const heading = wrapper.find('.page-title');
      heading.element.textContent = title;
      await heading.trigger('blur');
    }

    async function mountWithFakeTimers() {
      const wrapper = mountPage();
      await flushPromises();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return wrapper;
    }

    const titleSaves = () =>
      mockPagesStore.updatePageData.mock.calls.filter(([, input]) => 'title' in input);

    it.each([
      ['unmount', async (w: ReturnType<typeof mountPage>) => w.unmount()],
      ['page switch', (w: ReturnType<typeof mountPage>) => w.setProps({ pageId: 'page-2' })],
    ])('saves the last title to the edited page on %s, once', async (_name, leave) => {
      const wrapper = await mountWithFakeTimers();
      await typeTitle(wrapper, 'Draft');
      await typeTitle(wrapper, 'Final');
      await vi.advanceTimersByTimeAsync(100);

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(titleSaves()).toEqual([['page-1', { title: 'Final' }]]);
      expect(mockSyncStore.markSaved).toHaveBeenCalledWith('title-page-1');
    });

    it.each([
      ['unmount', async (w: ReturnType<typeof mountPage>) => w.unmount()],
      ['page switch', (w: ReturnType<typeof mountPage>) => w.setProps({ pageId: 'page-2' })],
    ])('does not save the title again on %s after the delay ran', async (_name, leave) => {
      const wrapper = await mountWithFakeTimers();
      await typeTitle(wrapper, 'Saved');
      await vi.advanceTimersByTimeAsync(600);

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(titleSaves()).toHaveLength(1);
    });

    it.each([
      ['unmount', async (w: ReturnType<typeof mountPage>) => w.unmount()],
      ['page switch', (w: ReturnType<typeof mountPage>) => w.setProps({ pageId: 'page-2' })],
    ])('saves a title that still has the focus on %s', async (_name, leave) => {
      mockPagesStore.fetchPage.mockResolvedValue({ title: 'Untitled', htmlContent: '' });
      const wrapper = mountPage();
      await flushPromises();
      await focusAndType(wrapper, '.page-title', 'Still typing');

      await leave(wrapper);
      await flushPromises();

      expect(titleSaves()).toEqual([['page-1', { title: 'Still typing' }]]);
      expect(mockPagesStore.trashPage).not.toHaveBeenCalledWith('page-1');
    });

    it('does not give the removed title to the next page (Chromium blur)', async () => {
      emulateBlurOnRemoval();
      const wrapper = mountPage();
      await flushPromises();
      await focusAndType(wrapper, '.page-title', 'Still typing');

      await wrapper.setProps({ pageId: 'page-2' });
      await flushPromises();
      wrapper.unmount();
      await flushPromises();
      vi.restoreAllMocks();

      expect(titleSaves()).toEqual([['page-1', { title: 'Still typing' }]]);
    });

    it.each([
      ['an unchanged title', 'Test Page', 'Test Page'],
      ['an empty heading that was not edited', '', '  '],
    ])('saves nothing when %s loses the focus', async (_name, stored, shown) => {
      mockPagesStore.fetchPage.mockResolvedValue({ title: stored, htmlContent: '<p>x</p>' });
      const wrapper = await mountWithFakeTimers();
      await typeTitle(wrapper, shown);

      wrapper.unmount();
      await vi.advanceTimersByTimeAsync(1000);

      expect(titleSaves()).toEqual([]);
    });

    it('sends no title when none was edited', async () => {
      const wrapper = await mountWithFakeTimers();

      wrapper.unmount();
      await vi.advanceTimersByTimeAsync(1000);

      expect(titleSaves()).toEqual([]);
    });

    it.each([
      ['unmount', async (w: ReturnType<typeof mountPage>) => w.unmount()],
      ['page switch', (w: ReturnType<typeof mountPage>) => w.setProps({ pageId: 'page-2' })],
    ])('does not trash a new page whose title is flushed on %s', async (_name, leave) => {
      mockPagesStore.fetchPage.mockResolvedValue({ title: 'Untitled', htmlContent: '' });
      const wrapper = await mountWithFakeTimers();
      await typeTitle(wrapper, 'Named');

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(titleSaves()).toEqual([['page-1', { title: 'Named' }]]);
      expect(mockPagesStore.trashPage).not.toHaveBeenCalled();
    });
  });

  // ---- A page that did not load never gets another page's state ----

  describe('a next page that fails to load', () => {
    const offline = () => new ApiError('NETWORK_ERROR', 'Unable to reach the server');
    type Wrapper = ReturnType<typeof mountPage>;
    const leaves = [
      ['unmount', async (w: Wrapper) => w.unmount()],
      ['page switch', (w: Wrapper) => w.setProps({ pageId: 'page-3' })],
    ] as const;

    afterEach(() => {
      mockPagesStore.pages.clear();
    });

    async function switchToFailing(failure: Error): Promise<Wrapper> {
      const wrapper = mountPage();
      await flushPromises();
      mockPagesStore.fetchPage.mockRejectedValueOnce(failure);
      await wrapper.setProps({ pageId: 'page-2' });
      await flushPromises();
      mockPagesStore.updatePageData.mockClear();
      mockPagesStore.trashPage.mockClear();
      return wrapper;
    }

    it.each(leaves)('writes nothing to it offline on %s', async (_name, leave) => {
      mockPagesStore.pages.set('page-2', { title: 'Second' });
      const wrapper = await switchToFailing(offline());

      await leave(wrapper);
      await flushPromises();

      expect(mockPagesStore.updatePageData).not.toHaveBeenCalledWith('page-2', expect.anything());
      expect(mockPagesStore.trashPage).not.toHaveBeenCalledWith('page-2');
    });

    it.each([
      ['offline, with no cached title', offline()],
      ['after a server error', new ApiError('INTERNAL_ERROR', 'boom')],
    ])('does not trash it %s', async (_name, failure) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const wrapper = await switchToFailing(failure);

      wrapper.unmount();
      await flushPromises();

      expect(mockPagesStore.trashPage).not.toHaveBeenCalled();
      expect(mockPagesStore.updatePageData).not.toHaveBeenCalled();
    });

    it('does not trash the first page opened when it fails to load', async () => {
      mockPagesStore.fetchPage.mockRejectedValue(offline());
      const wrapper = mountPage();
      await flushPromises();

      wrapper.unmount();
      await flushPromises();

      expect(mockPagesStore.trashPage).not.toHaveBeenCalled();
    });

    it('still trashes a new page that loaded and was left empty', async () => {
      mockPagesStore.fetchPage.mockResolvedValue({ title: 'Untitled', htmlContent: '' });
      const wrapper = mountPage();
      await flushPromises();

      await wrapper.setProps({ pageId: 'page-2' });
      await flushPromises();

      expect(mockPagesStore.trashPage).toHaveBeenCalledWith('page-1');
    });
  });
});
