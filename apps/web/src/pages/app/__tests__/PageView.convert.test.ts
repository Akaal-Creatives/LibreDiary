// @vitest-environment jsdom
// A page whose text exists only as Yjs state gets its saved text on first open,
// and nothing else is ever converted.
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref, shallowRef, type ShallowRef } from 'vue';
import * as Y from 'yjs';

const pagesStore = vi.hoisted(() => ({
  fetchPage: vi.fn(),
  setCurrentPage: vi.fn(),
  expandToPage: vi.fn(),
  currentPage: null,
  updatePageData: vi.fn(),
  trashPage: vi.fn(),
  hasPageContent: vi.fn().mockReturnValue(false),
  isCiphertext: vi.fn().mockReturnValue(false),
  pages: new Map<string, { title: string; htmlContent?: string }>(),
}));
const authStore = vi.hoisted(() => ({
  currentOrganizationId: 'org-1',
  organizations: [{ id: 'org-1', isEncrypted: false }],
  currentOrganization: { id: 'org-1', isEncrypted: false },
  user: { id: 'user-1', name: 'Test', email: 'test@example.com' },
}));
const getYjsState = vi.hoisted(() => vi.fn());
let collab: Record<string, unknown> & { ydoc: ShallowRef<Y.Doc> };

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ params: {} }),
}));
vi.mock('@/stores', () => ({
  usePagesStore: () => pagesStore,
  useSyncStore: () => ({
    startOperation: vi.fn(),
    markSaving: vi.fn(),
    markSaved: vi.fn(),
    markError: vi.fn(),
  }),
  useAuthStore: () => authStore,
  useOfflineStore: () => ({}),
}));
vi.mock('@/composables', () => ({
  useCollaboration: () => collab,
  useMarkdownExport: () => ({ downloadAsMarkdown: vi.fn(), importFromFile: vi.fn() }),
}));
vi.mock('@/components/editor', async () => ({
  TiptapEditor: (await import('@/components/editor/TiptapEditor.vue')).default,
  // As Tiptap's bubble menu does: it takes its own element out of the page
  AiBubbleMenu: {
    template: '<div />',
    mounted(this: { $el: Element }) {
      this.$el.remove();
    },
  },
}));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authStore }));
vi.mock('@/services/pages.service', () => ({ pagesService: { getYjsState } }));
vi.mock('@/services/comments.service', () => ({
  commentsService: { getCommentCount: vi.fn().mockResolvedValue(0) },
}));
vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/PageCoverImage.vue', () => ({
  default: { props: ['readOnly'], template: '<div />' },
}));

import PageView from '../PageView.vue';
import { ApiError } from '@/services/api';
import { i18n } from '@/i18n';
// The server's encoder and seed data: the code that writes these states
import {
  tiptapJsonToYjsState,
  type TiptapNode,
} from '../../../../../server/src/utils/tiptap-to-yjs';
import { BUILTIN_TEMPLATES } from '../../../../../server/src/modules/templates/builtin-templates';
// The golden document of the Notion import fixture
import notionPage from '../../../../../server/src/modules/templates/notion-import/__tests__/fixtures/weekly-plan.expected.json';

const STATE = new Uint8Array(tiptapJsonToYjsState(BUILTIN_TEMPLATES[0]!.content));
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
/** A page as the server first sends it: the state as JSON, no saved text. */
const unconverted = {
  title: 'Plan',
  htmlContent: null,
  yjsState: { ...STATE },
  contentRevision: 4,
};

let wrapper: ReturnType<typeof mountPage>;
let online = true;
let saved: string | null = null;

function mountPage() {
  return mount(PageView, {
    props: { pageId: 'page-1' },
    global: {
      plugins: [i18n],
      stubs: { Teleport: true, ShareModal: true, VersionHistoryModal: true, CommentsPanel: true },
    },
  });
}

const editor = () => wrapper.findComponent({ name: 'TiptapEditor' }).vm.editor;

async function settle(ms = 0) {
  for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(0);
}

async function open() {
  wrapper = mountPage();
  await settle();
  // The conversion reads the device and the server before it saves
  await vi.dynamicImportSettled();
  await settle();
}

function expectReadOnlyAndUnsaved(notice: string) {
  expect(pagesStore.updatePageData).not.toHaveBeenCalled();
  expect(editor().isEditable).toBe(false);
  expect(wrapper.text()).toContain(notice);
}

const text = (key: string) => i18n.global.t(`pageBody.${key}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  setActivePinia(createPinia());
  vi.clearAllMocks();
  online = true;
  saved = null;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  authStore.currentOrganization.isEncrypted = false;
  pagesStore.isCiphertext.mockReturnValue(false);
  pagesStore.fetchPage.mockImplementation(async () =>
    saved === null
      ? unconverted
      : { ...unconverted, htmlContent: saved, contentRevision: 5, htmlFromYjs: true }
  );
  pagesStore.updatePageData.mockImplementation(async (_id, input) => {
    if (input.htmlContent && input.fromYjs) saved = input.htmlContent;
    return { contentRevision: 5 };
  });
  getYjsState.mockReset().mockResolvedValue({ state: base64(STATE), contentRevision: 4 });
  collab = {
    isConnected: ref(false),
    isSynced: ref(false),
    isLocalLoaded: ref(true),
    sessionExpired: ref(false),
    isReadOnly: ref(false),
    connectionError: ref(null),
    connectedUsers: ref([]),
    ydoc: shallowRef(new Y.Doc()),
    provider: shallowRef(null),
  };
});

afterEach(async () => {
  wrapper.unmount();
  await settle();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PageView conversion of a state into saved text', () => {
  it('saves the text once, with its revision, and loads the page to edit', async () => {
    await open();

    expect(pagesStore.updatePageData).toHaveBeenCalledTimes(1);
    expect(pagesStore.updatePageData).toHaveBeenCalledWith('page-1', {
      htmlContent: saved,
      expectedRevision: 4,
      fromYjs: true,
    });
    expect(editor().isEditable).toBe(true);
    expect(editor().getText()).toContain(
      BUILTIN_TEMPLATES[0]!.content.content![0]!.content![0]!.text
    );

    pagesStore.updatePageData.mockClear();
    editor().commands.focus('end');
    editor().commands.insertContent(' typed');
    await settle(2000);
    expect(pagesStore.updatePageData).toHaveBeenCalledWith('page-1', {
      htmlContent: expect.stringContaining('typed'),
      expectedRevision: 5,
    });
  });

  it('opens a page of a Notion import to edit', async () => {
    const state = tiptapJsonToYjsState(notionPage as TiptapNode);
    getYjsState.mockResolvedValue({ state: base64(new Uint8Array(state)), contentRevision: 4 });

    await open();

    expect(saved).toContain('<h2>Goals</h2>');
    expect(editor().isEditable).toBe(true);
    expect(editor().getText()).toContain('Goals');
  });

  it('leaves the device copy of the document as it is', async () => {
    const before = Y.encodeStateAsUpdate(collab.ydoc.value);

    await open();

    expect(Y.encodeStateAsUpdate(collab.ydoc.value)).toEqual(before);
  });

  it('loads the page again, and saves no more, when another member was first', async () => {
    pagesStore.updatePageData.mockImplementation(async () => {
      saved = '<p>Their text</p>';
      throw new ApiError('CONTENT_CHANGED', 'changed');
    });

    await open();

    expect(pagesStore.updatePageData).toHaveBeenCalledTimes(1);
    expect(editor().getText()).toBe('Their text');
    expect(editor().isEditable).toBe(true);
  });

  it('tries once only when the page still has no saved text', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('CONTENT_CHANGED', 'changed'));

    await open();
    await settle(10_000);

    expect(pagesStore.updatePageData).toHaveBeenCalledTimes(1);
    expect(editor().isEditable).toBe(false);
  });

  it('stays read-only, with no retry, when the save fails', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('INTERNAL_ERROR', 'down'));

    await open();
    await settle(10_000);

    expect(pagesStore.updatePageData).toHaveBeenCalledTimes(1);
    expect(editor().isEditable).toBe(false);
    expect(wrapper.text()).toContain(text('unconverted'));
  });

  it('converts nothing for a member who cannot edit, and says who can', async () => {
    pagesStore.fetchPage.mockResolvedValue({ ...unconverted, canEdit: false });

    await open();

    expect(getYjsState).not.toHaveBeenCalled();
    expectReadOnlyAndUnsaved(text('unconvertedViewer'));
  });

  it('converts nothing in a locked workspace', async () => {
    authStore.currentOrganization.isEncrypted = true;

    await open();

    expect(getYjsState).not.toHaveBeenCalled();
    expectReadOnlyAndUnsaved(text('unconverted'));
  });

  it('converts nothing offline', async () => {
    online = false;

    await open();

    expect(getYjsState).not.toHaveBeenCalled();
    expectReadOnlyAndUnsaved(text('unconverted'));
  });

  it('saves nothing when the editor cannot hold all of the state', async () => {
    const lossy = tiptapJsonToYjsState({ type: 'doc', content: [{ type: 'poll' }] });
    getYjsState.mockResolvedValue({ state: base64(new Uint8Array(lossy)), contentRevision: 4 });

    await open();

    expect(getYjsState).toHaveBeenCalled();
    expectReadOnlyAndUnsaved(text('unconverted'));
  });

  it.each(['<p>Saved text</p>', '<p></p>', '<p><br></p>', ''])(
    'never converts a page that has both copies: %j',
    async (htmlContent) => {
      pagesStore.fetchPage.mockResolvedValue({ ...unconverted, htmlContent });

      await open();
      await settle(10_000);

      expect(getYjsState).not.toHaveBeenCalled();
      expect(pagesStore.updatePageData).not.toHaveBeenCalled();
    }
  );

  it('does not bin an untitled page it converted to an empty body', async () => {
    pagesStore.fetchPage.mockResolvedValue({
      ...unconverted,
      title: 'Untitled',
      htmlContent: '<p></p>',
      htmlFromYjs: true,
    });

    await open();
    wrapper.unmount();
    await settle();

    expect(pagesStore.trashPage).not.toHaveBeenCalled();
  });
});
