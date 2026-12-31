// @vitest-environment jsdom
// A page opened with no device copy must show its saved text, and nothing may
// replace that text with a document that was not loaded from it.
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref, shallowRef } from 'vue';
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
const syncStore = vi.hoisted(() => ({
  startOperation: vi.fn(),
  markSaving: vi.fn(),
  markSaved: vi.fn(),
  markError: vi.fn(),
}));
const authStore = vi.hoisted(() => ({
  currentOrganizationId: 'org-1',
  currentOrganization: { id: 'org-1', isEncrypted: false },
  user: { id: 'user-1', name: 'Test', email: 'test@example.com' },
}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let collab: Record<string, any>;
/** What the view passed to useCollaboration. */
let collabOptions: {
  syncLineage: () => string | null;
  onAuthenticationFailed: (reason: string) => void;
  onServerReset: () => void;
};

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ params: {} }),
}));
vi.mock('@/stores', () => ({
  usePagesStore: () => pagesStore,
  useSyncStore: () => syncStore,
  useAuthStore: () => authStore,
  useOfflineStore: () => ({}),
}));
vi.mock('@/composables', () => ({
  useCollaboration: (options: typeof collabOptions) => {
    collabOptions = options;
    return collab;
  },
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
import { openLocalDb } from '@/services/local-db';
import { useUploadsStore } from '@/stores/uploads';
import { useToast } from '@/composables/useToast';

const SAVED = '<p>Quarterly plan body.</p>';
let wrapper: ReturnType<typeof mountPage>;

function mountPage(pageId = 'page-1') {
  return mount(PageView, {
    props: { pageId },
    global: {
      plugins: [i18n],
      stubs: {
        Teleport: true,
        ShareModal: true,
        CommentsPanel: true,
        VersionHistoryModal: {
          name: 'VersionHistoryModal',
          props: ['access', 'prepare'],
          template: '<div />',
        },
      },
    },
  });
}

/** The device copy main left behind: only what was typed on the blank editor. */
function deviceCopy(text: string): Y.Doc {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  return doc;
}

const editor = () => wrapper.findComponent({ name: 'TiptapEditor' }).vm.editor;
const bodySaves = () =>
  pagesStore.updatePageData.mock.calls.filter(([, input]) => 'htmlContent' in input);

/** Let IndexedDB and promises settle under fake timers. */
async function settle(ms = 0) {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
}

async function open(pageId?: string) {
  wrapper = mountPage(pageId);
  await settle();
  return wrapper;
}

async function type(text: string) {
  editor().commands.focus('end');
  editor().commands.insertContent(text);
  await settle();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  setActivePinia(createPinia());
  vi.clearAllMocks();
  pagesStore.pages.clear();
  pagesStore.hasPageContent.mockReturnValue(false);
  pagesStore.isCiphertext.mockReturnValue(false);
  pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: SAVED });
  pagesStore.updatePageData.mockResolvedValue({});
  collab = {
    isConnected: ref(false),
    isSynced: ref(false),
    isReadOnly: ref(false),
    isLocalLoaded: ref(true),
    sessionExpired: ref(false),
    connectionError: ref(null),
    connectedUsers: ref([]),
    ydoc: shallowRef(new Y.Doc()),
    provider: shallowRef(null),
  };
  await (await openLocalDb('user-1')).clear('meta');
});

afterEach(async () => {
  wrapper.unmount();
  await settle();
  vi.useRealTimers();
});

describe('PageView body', () => {
  it('shows the saved text without waiting for a sync, and writes nothing', async () => {
    await open();

    expect(editor().getText()).toBe('Quarterly plan body.');
    await settle(10_000);
    wrapper.unmount();
    await settle();
    expect(bodySaves()).toEqual([]);
  });

  it('asks the server for the page, not the copy in memory', async () => {
    await open();

    expect(pagesStore.fetchPage).toHaveBeenCalledWith('page-1', { fresh: true });
  });

  it('keeps the saved text when the user types', async () => {
    await open();
    await type(' x');
    await settle(2000);

    expect(bodySaves()).toEqual([['page-1', { htmlContent: '<p>Quarterly plan body. x</p>' }]]);
  });

  it('has no editor before the saved text has arrived', async () => {
    pagesStore.fetchPage.mockReturnValue(new Promise(() => {}));
    await open();
    await settle(10_000);

    expect(wrapper.findComponent({ name: 'TiptapEditor' }).exists()).toBe(false);
  });

  it('saves a pending edit to the page that was edited', async () => {
    await open();
    await type(' x');
    pagesStore.fetchPage.mockResolvedValue({ title: 'Other', htmlContent: '<p>Other</p>' });
    await wrapper.setProps({ pageId: 'page-2' });
    await settle(5000);

    expect(bodySaves()).toEqual([['page-1', { htmlContent: '<p>Quarterly plan body. x</p>' }]]);
    expect(editor().getText()).toBe('Other');
  });

  it('says that a live page kept the text, keeps the draft and sends it no more', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('STORED_AS_INCOMING_COPY', 'kept'));
    await open();

    await type(' x');
    await settle(2000);
    expect(useToast().toasts.value.at(-1)).toMatchObject({
      type: 'info',
      message: i18n.global.t('pageBody.storedForReview'),
    });
    await settle(10000);

    expect(bodySaves()).toHaveLength(1);
  });

  it('never says saved when the rate limit refused the text, and sends it when the page is left', async () => {
    pagesStore.updatePageData.mockRejectedValue(
      new ApiError('RATE_LIMIT_EXCEEDED', 'Too many requests')
    );
    await open();
    await type(' x');
    await settle(2000);

    expect(syncStore.markError).toHaveBeenCalledWith('content-page-1', expect.any(String));
    expect(syncStore.markSaved).not.toHaveBeenCalled();
    expect(editor().getText()).toBe('Quarterly plan body. x');
    const drafts = await (await openLocalDb('user-1')).getAll('meta');
    expect(drafts).toContainEqual(
      expect.objectContaining({ html: '<p>Quarterly plan body. x</p>' })
    );

    pagesStore.updatePageData.mockResolvedValue({ contentRevision: 1 });
    wrapper.unmount();
    await settle();

    expect(bodySaves()).toHaveLength(2);
    expect(syncStore.markSaved).toHaveBeenCalledWith('content-page-1');
  });

  describe('after the rate limit refused the text', () => {
    const limited = () =>
      new ApiError('RATE_LIMIT_EXCEEDED', 'Too many requests', undefined, {
        status: 429,
        retryAfterMs: 30_000,
      });
    const sent = () =>
      bodySaves().map(([, input]) => [input.htmlContent, input.expectedRevision] as const);

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      pagesStore.fetchPage.mockResolvedValue({
        title: 'Plan',
        htmlContent: SAVED,
        contentRevision: 4,
      });
      pagesStore.updatePageData.mockRejectedValue(limited());
    });

    it('sends it again by itself, once for each window, from the same revision', async () => {
      await open();
      await type(' x');
      await settle(2000);
      expect(sent()).toHaveLength(1);

      await settle(29_900);
      expect(sent()).toHaveLength(1);
      await settle(200);
      expect(sent()).toHaveLength(2);

      pagesStore.updatePageData.mockResolvedValue({ contentRevision: 5 });
      await settle(30_000);
      const text = '<p>Quarterly plan body. x</p>';
      expect(sent()).toEqual([
        [text, 4],
        [text, 4],
        [text, 4],
      ]);
      expect(syncStore.markSaved).toHaveBeenCalledTimes(1);
      await settle(120_000);
      expect(sent()).toHaveLength(3);
    });

    it('sends only the newest text', async () => {
      await open();
      await type(' x');
      await settle(2000);
      pagesStore.updatePageData.mockResolvedValue({ contentRevision: 5 });

      await type(' y');
      await settle(60_000);

      expect(sent().map(([html]) => html)).toEqual([
        '<p>Quarterly plan body. x</p>',
        '<p>Quarterly plan body. x y</p>',
      ]);
    });

    it('stops when the retry finds a text that changed elsewhere', async () => {
      await open();
      await type(' x');
      await settle(2000);
      pagesStore.updatePageData.mockRejectedValue(new ApiError('CONTENT_CHANGED', 'changed'));

      await settle(300_000);

      expect(sent()).toHaveLength(2);
    });

    it('sends nothing later from a page that was left', async () => {
      await open();
      await type(' x');
      await settle(2000);
      wrapper.unmount();
      await settle();
      const calls = sent().length;

      await settle(300_000);

      expect(sent()).toHaveLength(calls);
    });

    it('does not repeat a save that failed for another reason', async () => {
      pagesStore.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
      await open();
      await type(' x');
      await settle(300_000);

      expect(sent()).toHaveLength(1);
    });
  });

  it('saves a pending edit before it loads the same page again', async () => {
    const order: string[] = [];
    pagesStore.updatePageData.mockImplementation(async () => {
      order.push('save');
      return { contentRevision: 1 };
    });
    pagesStore.fetchPage.mockImplementation(async () => {
      order.push('fetch');
      return { title: 'Plan', htmlContent: SAVED };
    });
    await open();
    await type(' x');
    wrapper.findComponent({ name: 'PageCoverImage' }).vm.$emit('update');
    await settle();

    expect(order).toEqual(['fetch', 'save', 'fetch']);
  });

  it('shows the saved text, not the device copy, and holds the copy unchanged', async () => {
    collab.ydoc.value = deviceCopy('Typed on main.');
    const before = Y.encodeStateAsUpdate(collab.ydoc.value);
    await open();

    expect(editor().getText()).toBe('Quarterly plan body.');
    expect(wrapper.find('.held-text').text()).toContain('Typed on main.');
    await type(' x');
    await settle(2000);
    expect(bodySaves()[0]![1].htmlContent).toBe('<p>Quarterly plan body. x</p>');
    expect(Y.encodeStateAsUpdate(collab.ydoc.value)).toEqual(before);
  });

  it('does not report a device copy that the saved text already holds', async () => {
    collab.ydoc.value = deviceCopy('plan body.');
    await open();

    expect(wrapper.find('.held-text').exists()).toBe(false);
  });

  it('keeps text whose save failed, and offers it without applying it', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await type(' unsent');
    await settle(2000);
    wrapper.unmount();
    await settle();

    pagesStore.updatePageData.mockReset().mockResolvedValue({});
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: '<p>Newer text</p>' });
    await open();
    await settle(5000);

    expect(editor().getText()).toBe('Newer text');
    expect(wrapper.find('.held-text').text()).toContain('Quarterly plan body. unsent');
    expect(bodySaves()).toEqual([]);
  });

  it('never sends a failed edit over the text a reload brought', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await type(' unsent');
    await settle(2000);
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: '<p>Newer text</p>' });
    wrapper.findComponent({ name: 'PageCoverImage' }).vm.$emit('update');
    await settle();
    pagesStore.updatePageData.mockReset().mockResolvedValue({});
    wrapper.unmount();
    await settle();

    expect(bodySaves()).toEqual([]);
  });

  it('forgets the kept text once the save succeeds', async () => {
    await open();
    await type(' sent');
    await settle(2000);
    wrapper.unmount();
    await settle();
    await open();

    expect(wrapper.find('.held-text').exists()).toBe(false);
  });

  it('deletes a kept text that the saved page already holds', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await type(' x');
    await settle(2000);
    wrapper.unmount();
    await settle();
    // It did reach the server: only the answer was lost
    pagesStore.fetchPage.mockResolvedValue({
      title: 'Plan',
      htmlContent: '<p>Quarterly plan body. x</p>',
    });
    await open();
    wrapper.unmount();
    await settle();
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: '<p>Later edit</p>' });
    await open();

    expect(wrapper.find('.held-text').exists()).toBe(false);
  });

  it('is read-only offline with the copy in memory', async () => {
    pagesStore.hasPageContent.mockReturnValue(true);
    pagesStore.pages.set('page-1', { title: 'Plan', htmlContent: SAVED });
    pagesStore.fetchPage.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    await open();

    expect(editor().getText()).toBe('Quarterly plan body.');
    expect(editor().isEditable).toBe(false);
    editor().commands.insertContent('forced');
    await settle(5000);
    expect(bodySaves()).toEqual([]);
  });

  it('shows no editor offline with nothing saved in memory, only the held copy', async () => {
    collab.ydoc.value = deviceCopy('Typed offline.');
    pagesStore.fetchPage.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    await open();

    expect(wrapper.findComponent({ name: 'TiptapEditor' }).exists()).toBe(false);
    expect(wrapper.find('.held-text').text()).toContain('Typed offline.');
  });

  it('shows no editor for a locked page, and writes nothing', async () => {
    pagesStore.isCiphertext.mockReturnValue(true);
    pagesStore.fetchPage.mockResolvedValue({ title: 'Secret', htmlContent: 'CIPHERTEXT' });
    await open();

    expect(wrapper.findComponent({ name: 'TiptapEditor' }).exists()).toBe(false);
    expect(wrapper.text()).not.toContain('CIPHERTEXT');
    wrapper.unmount();
    await settle(5000);
    expect(bodySaves()).toEqual([]);
  });

  it('drops a queued image only once the page with its URL is saved', async () => {
    const uploads = useUploadsStore();
    const savedInPage = vi.spyOn(uploads, 'savedInPage').mockResolvedValue();
    pagesStore.updatePageData.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'offline'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await type(' x');
    await settle(2000);
    expect(savedInPage).not.toHaveBeenCalled();

    await type('y');
    await settle(2000);
    expect(savedInPage).toHaveBeenCalledWith('<p>Quarterly plan body. xy</p>');
  });

  // As GET page sends the bytes of a duplicated, templated or imported page
  it.each([
    ['indexed', { 0: 1, 1: 2, 2: 3 }],
    ['Buffer', { type: 'Buffer', data: [1, 2, 3] }],
  ])('is read-only when the text exists only as Yjs state (%s)', async (_form, yjsState) => {
    pagesStore.fetchPage.mockResolvedValue({ title: 'Untitled', htmlContent: null, yjsState });
    await open();

    expect(editor().isEditable).toBe(false);
    expect(wrapper.text()).toContain(i18n.global.t('pageBody.unconverted'));
    editor().commands.insertContent('forced');
    await settle(5000);
    wrapper.unmount();
    await settle();
    expect(bodySaves()).toEqual([]);
    expect(pagesStore.trashPage).not.toHaveBeenCalled();
  });

  it.each([
    ['no state', null],
    ['an empty document', { 0: 0, 1: 0 }],
  ])('lets a page with no HTML and %s be written', async (_name, yjsState) => {
    pagesStore.fetchPage.mockResolvedValue({ title: 'New', htmlContent: null, yjsState });
    await open();

    expect(editor().isEditable).toBe(true);
  });

  it('never saves a page whose content the editor cannot hold', async () => {
    pagesStore.fetchPage.mockResolvedValue({
      title: 'Plan',
      htmlContent: '<p>a</p><iframe>lost</iframe>',
    });
    await open();
    editor().commands.insertContent('forced');
    await settle(5000);
    wrapper.unmount();
    await settle();

    expect(bodySaves()).toEqual([]);
  });
});

describe('PageView for a member who can only view', () => {
  const NOTICE = 'You can read this page. You cannot change it.';
  const title = () => wrapper.find('.page-title');
  const drafts = async () => (await openLocalDb('user-1')).getAllKeys('meta');
  const cover = () => wrapper.findComponent({ name: 'PageCoverImage' });

  async function renameTo(text: string) {
    title().element.textContent = text;
    await title().trigger('blur');
    await settle(2000);
  }

  it('is read-only, says so, and sends and keeps nothing', async () => {
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: SAVED, canEdit: false });
    await open();

    expect(editor().getText()).toBe('Quarterly plan body.');
    expect(editor().isEditable).toBe(false);
    expect(title().attributes('contenteditable')).toBe('false');
    expect(wrapper.find('.page-icon-btn').exists()).toBe(false);
    expect(wrapper.find('[title="Import Markdown"]').exists()).toBe(false);
    expect(cover().props('readOnly')).toBe(true);
    expect(wrapper.find('[role="alert"]').text()).toBe(NOTICE);

    editor().commands.insertContent('forced');
    await renameTo('Forced title');
    wrapper.unmount();
    await settle(5000);

    expect(pagesStore.updatePageData).not.toHaveBeenCalled();
    expect(await drafts()).toEqual([]);
  });

  it('never trashes an empty page on leave', async () => {
    pagesStore.fetchPage.mockResolvedValue({ title: 'Untitled', htmlContent: '', canEdit: false });
    await open();
    wrapper.unmount();
    await settle();

    expect(pagesStore.trashPage).not.toHaveBeenCalled();
  });

  it('changes nothing for a member who can edit', async () => {
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: SAVED, canEdit: true });
    await open();

    expect(editor().isEditable).toBe(true);
    expect(title().attributes('contenteditable')).toBe('true');
    expect(wrapper.find('.page-icon-btn').exists()).toBe(true);
    expect(cover().props('readOnly')).toBe(false);
    expect(wrapper.text()).not.toContain(NOTICE);
    await type(' x');
    await settle(2000);
    expect(bodySaves()).toHaveLength(1);
  });

  it('stops saving and holds the text when the right is removed while open', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('PAGE_READ_ONLY', 'view only'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await type(' unsent');
    await settle(2000);

    expect(editor().isEditable).toBe(false);
    expect(wrapper.find('.held-text').text()).toContain('Quarterly plan body. unsent');
    expect(wrapper.text()).toContain(NOTICE);
    wrapper.unmount();
    await settle(5000);
    expect(bodySaves()).toHaveLength(1);
  });

  it('drops an edit typed while the refused save was still on its way', async () => {
    let refuse = (_error: Error) => {};
    pagesStore.updatePageData.mockReturnValue(new Promise((_resolve, reject) => (refuse = reject)));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await type(' first');
    await settle(2000);
    await type(' second');
    refuse(new ApiError('PAGE_READ_ONLY', 'view only'));
    await settle(5000);
    wrapper.unmount();
    await settle(5000);

    expect(bodySaves()).toHaveLength(1);
  });

  it('turns read-only when a title save is refused', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('PAGE_READ_ONLY', 'view only'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    await renameTo('New name');

    expect(editor().isEditable).toBe(false);
    expect(wrapper.text()).toContain(NOTICE);
  });
});

describe('PageView body revision', () => {
  const NOTICE =
    'Someone else changed this page while you were writing. Your text is safe below. Copy it, then open the page as it is now.';
  const changed = () => new ApiError('CONTENT_CHANGED', 'changed', { contentRevision: 9 });
  const showNow = () => wrapper.find('[data-test="show-current"]');
  const sent = () => bodySaves().map(([, input]) => input.expectedRevision);
  const leave = async () => {
    wrapper.unmount();
    await settle(5000);
  };

  beforeEach(() => {
    pagesStore.fetchPage.mockResolvedValue({
      title: 'Plan',
      htmlContent: SAVED,
      contentRevision: 4,
    });
    let revision = 4;
    pagesStore.updatePageData.mockImplementation(async () => ({ contentRevision: ++revision }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('sends the revision of the load, then of the last answer', async () => {
    await open();
    await type(' a');
    await settle(2000);
    await type(' b');
    await settle(2000);

    expect(sent()).toEqual([4, 5]);
  });

  it('never conflicts with itself while the server is slow', async () => {
    const answers: ((page: object) => void)[] = [];
    pagesStore.updatePageData.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve))
    );
    await open();
    await type(' a');
    await settle(2000);
    await type(' b');
    await settle(2000);
    // The second save waits for the first answer
    expect(sent()).toEqual([4]);
    answers[0]!({ contentRevision: 5 });
    await settle();

    expect(sent()).toEqual([4, 5]);
    expect(wrapper.text()).not.toContain(NOTICE);
    // Later tests wait for the saves of this page
    answers[1]!({ contentRevision: 6 });
    await settle();
  });

  it('keeps its own revision when another save of the page brings a later one', async () => {
    pagesStore.updatePageData.mockImplementation(async () => ({ contentRevision: 50 }));
    await open();
    wrapper.find('.page-title').element.textContent = 'Renamed';
    await wrapper.find('.page-title').trigger('blur');
    await settle(2000);
    await type(' a');
    await settle(2000);

    expect(sent()).toEqual([4]);
  });

  it.each(['CONTENT_CHANGED', 'REVISION_REQUIRED'])(
    'stops, says so and holds the text on %s, with no retry',
    async (code) => {
      pagesStore.updatePageData.mockRejectedValue(new ApiError(code, 'refused'));
      await open();
      await type(' unsent');
      await settle(2000);

      expect(editor().isEditable).toBe(false);
      expect(wrapper.find('[role="alert"]').text()).toContain(NOTICE);
      expect(wrapper.find('.held-text').text()).toContain('Quarterly plan body. unsent');
      expect(showNow().element.tagName).toBe('BUTTON');
      await leave();
      expect(sent()).toEqual([4]);
    }
  );

  it('opens the page as it is now and still offers the held text', async () => {
    pagesStore.updatePageData.mockRejectedValueOnce(changed());
    await open();
    await type(' unsent');
    await settle(2000);
    pagesStore.fetchPage.mockResolvedValue({
      title: 'Plan',
      htmlContent: '<p>Their text</p>',
      contentRevision: 9,
    });
    await showNow().trigger('click');
    await settle(5000);

    expect(editor().getText()).toBe('Their text');
    expect(editor().isEditable).toBe(true);
    expect(wrapper.text()).not.toContain(NOTICE);
    expect(wrapper.find('.held-text').text()).toContain('Quarterly plan body. unsent');
    expect(sent()).toEqual([4]);
    await type(' mine');
    await settle(2000);
    expect(sent()).toEqual([4, 9]);
  });

  it('holds what was typed while the refused save was on its way, and sends none of it', async () => {
    let refuse = (_error: Error) => {};
    pagesStore.updatePageData.mockReturnValue(new Promise((_resolve, reject) => (refuse = reject)));
    await open();
    await type(' first');
    await settle(2000);
    await type(' second');
    await settle(2000);
    await type(' third');
    refuse(changed());
    await settle(5000);

    expect(wrapper.find('.held-text').text()).toContain('first second third');
    await leave();
    expect(sent()).toEqual([4]);
  });

  it('keeps showing the text when the device cannot store it', async () => {
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pagesStore.updatePageData.mockRejectedValueOnce(changed());
    await open();
    await type(' unsent');
    await settle(2000);
    await showNow().trigger('click');
    await settle(5000);

    expect(wrapper.find('.held-text').text()).toContain('Quarterly plan body. unsent');
    put.mockRestore();
  });

  it('keeps a refused edit of a page the user left, and offers it there', async () => {
    pagesStore.updatePageData.mockRejectedValue(changed());
    await open();
    await type(' unsent');
    pagesStore.fetchPage.mockResolvedValue({ title: 'Other', htmlContent: '<p>Other</p>' });
    await wrapper.setProps({ pageId: 'page-2' });
    await settle(5000);

    expect(editor().isEditable).toBe(true);
    expect(wrapper.text()).not.toContain(NOTICE);
    expect(useToast().toasts.value.map((toast) => toast.message)).toContain(
      i18n.global.t('pageBody.changedElsewhereToast')
    );
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: '<p>Their text</p>' });
    await wrapper.setProps({ pageId: 'page-1' });
    await settle(5000);
    expect(wrapper.find('.held-text').text()).toContain('Quarterly plan body. unsent');
  });

  it('records on a draft the revision it started from', async () => {
    pagesStore.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    await open();
    await type(' x');
    await settle(2000);

    const drafts = await (await openLocalDb('user-1')).getAll('meta');
    expect(drafts).toEqual([{ html: '<p>Quarterly plan body. x</p>', revision: 4 }]);
  });
});

describe('PageView and a version restore', () => {
  const history = () => wrapper.findComponent({ name: 'VersionHistoryModal' });
  const prepare = () => (history().props('prepare') as () => Promise<number | null>)();

  beforeEach(() => {
    pagesStore.fetchPage.mockResolvedValue({
      title: 'Plan',
      htmlContent: SAVED,
      contentRevision: 4,
    });
    pagesStore.updatePageData.mockResolvedValue({ contentRevision: 5 });
  });

  it('sends the pending edit first and gives the revision it made', async () => {
    await open();
    await type(' x');

    expect(await prepare()).toBe(5);
    expect(bodySaves()).toHaveLength(1);
  });

  it('gives no revision while the edit is not saved', async () => {
    pagesStore.updatePageData.mockRejectedValue(new Error('down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await open();
    await type(' x');

    expect(await prepare()).toBeNull();
  });

  it('shows the restored text at once', async () => {
    await open();
    pagesStore.fetchPage.mockResolvedValue({
      title: 'Plan',
      htmlContent: '<p>Brought back.</p>',
      contentRevision: 5,
    });

    history().vm.$emit('restored');
    await settle();

    expect(editor().getText()).toBe('Brought back.');
  });

  it('offers no restore to a member who cannot edit', async () => {
    pagesStore.fetchPage.mockResolvedValue({ title: 'Plan', htmlContent: SAVED, canEdit: false });
    await open();

    expect(history().props('access')).toBe('read-only');
  });
});

const lineage = () => collabOptions.syncLineage();
const collaborativeProp = () =>
  wrapper.findComponent({ name: 'TiptapEditor' }).props('collaborative');
const synced = { title: 'Plan', htmlContent: SAVED, syncState: 'SYNCED', yjsLineage: 'L1' };
const legacy = { title: 'Plan', htmlContent: SAVED, syncState: 'LEGACY', yjsLineage: null };

describe('PageView for a page that does not sync', () => {
  it.each([
    ['a LEGACY page', legacy],
    ['a page that waits for a choice', { ...legacy, syncState: 'NEEDS_CHOICE' }],
    ['a page with no sync state', { title: 'Plan', htmlContent: SAVED }],
  ])('asks for no provider for %s and saves the saved text', async (_case, page) => {
    pagesStore.fetchPage.mockResolvedValue({ ...page, contentRevision: 4 });
    await open();

    expect(lineage()).toBeNull();
    expect(collaborativeProp()).toBe(false);
    await type(' x');
    await settle(2000);
    expect(bodySaves()).toEqual([
      ['page-1', { htmlContent: '<p>Quarterly plan body. x</p>', expectedRevision: 4 }],
    ]);
  });

  it('asks for no provider offline, also for a SYNCED page in memory', async () => {
    pagesStore.fetchPage.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    pagesStore.hasPageContent.mockReturnValue(true);
    pagesStore.pages.set('page-1', synced);
    await open();

    expect(lineage()).toBeNull();
    expect(editor().isEditable).toBe(false);
  });
});

describe('PageView for a SYNCED page', () => {
  const history = () => wrapper.findComponent({ name: 'VersionHistoryModal' });
  const drafts = async () => (await openLocalDb('user-1')).getAllKeys('meta');
  /** The body as the sync brought it. */
  async function openSynced(page: Record<string, unknown> = synced) {
    pagesStore.fetchPage.mockResolvedValue(page);
    collab.ydoc.value = deviceCopy('Shared body.');
    await open();
    collab.isSynced.value = true;
    await settle();
  }

  it('shows the collaborative body, keeps no draft of it, and saves only the derived copy', async () => {
    await openSynced();

    expect(lineage()).toBe('L1');
    expect(collaborativeProp()).toBe(true);
    expect(editor().getText()).toBe('Shared body.');
    expect(editor().isEditable).toBe(true);
    expect(wrapper.find('.held-text').exists()).toBe(false);
    await type(' more');
    wrapper.unmount();
    await settle(5000);

    // No revision: every client derives the copy from one document
    expect(bodySaves()).toEqual([
      ['page-1', { htmlContent: '<p>Shared body. more</p>', derived: true, yjsLineage: 'L1' }],
    ]);
    expect(await drafts()).toEqual([]);
    expect(pagesStore.trashPage).not.toHaveBeenCalled();
  });

  it('offers a version restore in the browser only once the live body has synced', async () => {
    pagesStore.fetchPage.mockResolvedValue(synced);
    collab.ydoc.value = deviceCopy('Shared body.');
    await open();

    expect(history().props('access')).toBe('unavailable');

    collab.isSynced.value = true;
    await settle();

    expect(history().props('access')).toBe('ready');
  });

  it('sends one derived copy for edits that come close together, the last one', async () => {
    await openSynced();

    await type(' one');
    await settle(500);
    await type(' two');
    await settle(5000);

    expect(bodySaves()).toHaveLength(1);
    expect(bodySaves()[0]![1]).toMatchObject({ htmlContent: '<p>Shared body. one two</p>' });
  });

  it('sends the pending copy when the page is left', async () => {
    await openSynced();

    await type(' last');
    wrapper.unmount();
    await settle();

    expect(bodySaves()).toHaveLength(1);
  });

  it('never sends a derived copy before the first sync', async () => {
    pagesStore.fetchPage.mockResolvedValue(synced);
    collab.ydoc.value = deviceCopy('');
    await open();

    // The editor is read-only, but the document changes: an empty one would replace the copy
    await type('Typed before the sync');
    await settle(5000);

    expect(editor().isEditable).toBe(false);
    expect(bodySaves()).toEqual([]);
    // Nor when the sync arrives: what the document held before it is not a copy to keep
    collab.isSynced.value = true;
    await settle(5000);
    expect(bodySaves()).toEqual([]);
  });

  it('holds the copy while the connection is down and sends it when the sync returns', async () => {
    await openSynced();

    collab.isSynced.value = false;
    await type(' offline');
    await settle(5000);
    expect(bodySaves()).toEqual([]);

    collab.isSynced.value = true;
    await settle(5000);

    expect(bodySaves()).toHaveLength(1);
    expect(bodySaves()[0]![1]).toMatchObject({ htmlContent: '<p>Shared body. offline</p>' });
  });

  it('fetches the page state again when the server says the page is not SYNCED', async () => {
    await openSynced();
    pagesStore.updatePageData.mockRejectedValueOnce(new ApiError('PAGE_NOT_SYNCED', 'not synced'));
    pagesStore.fetchPage.mockResolvedValue(legacy);

    await type(' x');
    await settle(5000);

    expect(pagesStore.fetchPage).toHaveBeenCalledTimes(2);
    expect(lineage()).toBeNull();
  });

  it('stops saving when the right to edit was removed', async () => {
    await openSynced();
    pagesStore.updatePageData.mockRejectedValueOnce(new ApiError('PAGE_READ_ONLY', 'read-only'));

    await type(' x');
    await settle(5000);
    await type(' y');
    await settle(5000);

    expect(bodySaves()).toHaveLength(1);
  });

  it('is read-only until the first sync', async () => {
    pagesStore.fetchPage.mockResolvedValue(synced);
    await open();

    expect(editor().isEditable).toBe(false);
    collab.isSynced.value = true;
    await settle();
    expect(editor().isEditable).toBe(true);
  });

  it.each([
    ['the page response', { canEdit: false }, false],
    ['the scope of the provider', {}, true],
  ])('is read-only for a view-only member by %s', async (_by, fields, isReadOnly) => {
    collab.isReadOnly.value = isReadOnly;
    await openSynced({ ...synced, ...fields });

    expect(editor().isEditable).toBe(false);
    expect(wrapper.find('.page-title').attributes('contenteditable')).toBe('false');
    editor().commands.insertContent('forced');
    wrapper.unmount();
    await settle(5000);
    expect(pagesStore.updatePageData).not.toHaveBeenCalled();
    expect(pagesStore.trashPage).not.toHaveBeenCalled();
  });

  it('falls back to the saved text when the server says the page does not sync', async () => {
    await openSynced();
    pagesStore.fetchPage.mockResolvedValue(legacy);

    collabOptions.onAuthenticationFailed('page-not-synced');
    await settle();

    expect(wrapper.text()).not.toContain('Collaboration failed');
    expect(lineage()).toBeNull();
    expect(editor().getText()).toBe('Quarterly plan body.');
    expect(wrapper.find('.held-text').text()).toContain('Shared body.');
    expect(bodySaves()).toEqual([]);
  });

  it('fetches once on "update-or-reload", then asks for a reload', async () => {
    await openSynced();

    collabOptions.onAuthenticationFailed('update-or-reload');
    await settle();
    expect(pagesStore.fetchPage).toHaveBeenCalledTimes(2);
    expect(lineage()).toBe('L1');
    collabOptions.onAuthenticationFailed('update-or-reload');
    await settle();

    expect(pagesStore.fetchPage).toHaveBeenCalledTimes(2);
    expect(lineage()).toBeNull();
    expect(editor().isEditable).toBe(false);
    expect(wrapper.text()).toContain('Reload to get the latest version of the app');
    expect(wrapper.text()).not.toContain('Collaboration failed');
  });

  it('fetches the page state again when the server closes the document', async () => {
    await openSynced();
    pagesStore.fetchPage.mockResolvedValue(legacy);

    collabOptions.onServerReset();
    await settle();

    expect(pagesStore.fetchPage).toHaveBeenCalledTimes(2);
    expect(lineage()).toBeNull();
    expect(collaborativeProp()).toBe(false);
  });
});

describe('PageView connection errors', () => {
  it('still reports an authentication failure that is not from the gate', async () => {
    await open();

    collabOptions.onAuthenticationFailed('Access denied to this document');
    await settle();

    expect(wrapper.text()).toContain('Collaboration failed: Access denied to this document');
  });
});
