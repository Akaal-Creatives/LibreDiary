// @vitest-environment jsdom
// A LEGACY page that a member opens is compared and adopted once; every other page is left alone.
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref, shallowRef, type Ref, type ShallowRef } from 'vue';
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
  currentOrganization: { id: 'org-1', isEncrypted: false },
  user: { id: 'user-1', name: 'Test', email: 'test@example.com' },
}));
let collab: { ydoc: ShallowRef<Y.Doc>; isSynced: Ref<boolean>; [key: string]: unknown };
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
const adoption = vi.hoisted(() => ({ adoptOnOpen: vi.fn() }));
vi.mock('@/services/page-adoption', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  adoptOnOpen: adoption.adoptOnOpen,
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
import { useToast } from '@/composables/useToast';
import { openLocalDoc } from '@/services/local-ydoc';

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
  adoption.adoptOnOpen.mockResolvedValue({ kind: 'skipped', reason: 'off' });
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

const lineage = () => collabOptions.syncLineage();

const legacy = {
  title: 'Plan',
  htmlContent: SAVED,
  syncState: 'LEGACY',
  yjsLineage: null,
  contentRevision: 4,
  type: 'document',
};

describe('PageView adoption on open', () => {
  it('compares the copies once, with the saved text and revision as fetched', async () => {
    pagesStore.fetchPage.mockResolvedValue(legacy);

    await open();

    expect(adoption.adoptOnOpen).toHaveBeenCalledOnce();
    expect(adoption.adoptOnOpen.mock.calls[0]![0]).toMatchObject({
      orgId: 'org-1',
      pageId: 'page-1',
      html: SAVED,
      revision: 4,
      syncState: 'LEGACY',
    });
    expect(adoption.adoptOnOpen.mock.calls[0]![0].schema).toBe(editor().schema);
  });

  it('asks a member who can edit to compare the copies of a page that waits for a choice', async () => {
    pagesStore.fetchPage.mockResolvedValue({ ...legacy, syncState: 'NEEDS_CHOICE', canEdit: true });

    await open();

    expect(wrapper.text()).toContain('This page has two different copies');
    expect(wrapper.find('[data-test="open-compare"]').exists()).toBe(true);
  });

  it('tells a view-only member that someone who can edit will choose, with no action', async () => {
    pagesStore.fetchPage.mockResolvedValue({
      ...legacy,
      syncState: 'NEEDS_CHOICE',
      canEdit: false,
    });

    await open();

    expect(wrapper.text()).toContain('A member who can edit will choose.');
    expect(wrapper.find('[data-test="open-compare"]').exists()).toBe(false);
  });

  it('shows no notice for a page that is not waiting for a choice', async () => {
    pagesStore.fetchPage.mockResolvedValue(legacy);

    await open();

    expect(wrapper.text()).not.toContain('two different copies');
    expect(wrapper.text()).not.toContain('Two copies of this page');
  });

  it('passes the state of a page that waits for a choice', async () => {
    pagesStore.fetchPage.mockResolvedValue({ ...legacy, syncState: 'NEEDS_CHOICE' });

    await open();

    expect(adoption.adoptOnOpen.mock.calls[0]![0]).toMatchObject({ syncState: 'NEEDS_CHOICE' });
  });

  it('keeps the page editable on the saved-text path when the copies differ', async () => {
    adoption.adoptOnOpen.mockResolvedValue({ kind: 'needs-choice' });
    pagesStore.fetchPage.mockResolvedValue(legacy);
    await open();

    expect(editor().isEditable).toBe(true);
    await type(' x');
    await settle(2000);

    expect(bodySaves()).toEqual([
      ['page-1', { htmlContent: '<p>Quarterly plan body. x</p>', expectedRevision: 4 }],
    ]);
    expect(adoption.adoptOnOpen).toHaveBeenCalledOnce();
  });

  it('fetches the page again after an adoption, says so, and asks nothing more', async () => {
    adoption.adoptOnOpen.mockResolvedValue({
      kind: 'adopted',
      lineage: 'L-new',
      outcome: 'EQUAL',
      deviceCopyProven: true,
    });
    pagesStore.fetchPage.mockResolvedValueOnce(legacy).mockResolvedValue({
      ...legacy,
      syncState: 'SYNCED',
      yjsLineage: 'L-new',
      contentRevision: 5,
    });

    await open();

    expect(pagesStore.fetchPage).toHaveBeenCalledTimes(2);
    expect(lineage()).toBe('L-new');
    expect(adoption.adoptOnOpen).toHaveBeenCalledOnce();
    expect(useToast().toasts.value.at(-1)).toMatchObject({
      type: 'info',
      message: i18n.global.t('pageBody.nowLive'),
    });
  });

  it('fetches the page once after a conflict, and never loops', async () => {
    adoption.adoptOnOpen.mockResolvedValue({ kind: 'conflict' });
    pagesStore.fetchPage.mockResolvedValue(legacy);

    await open();
    await settle(5000);

    expect(pagesStore.fetchPage).toHaveBeenCalledTimes(2);
    expect(adoption.adoptOnOpen).toHaveBeenCalledOnce();
  });

  it('opens the live page when another member adopted it first', async () => {
    adoption.adoptOnOpen.mockResolvedValue({ kind: 'conflict' });
    pagesStore.fetchPage
      .mockResolvedValueOnce(legacy)
      .mockResolvedValue({ ...legacy, syncState: 'SYNCED', yjsLineage: 'L9', contentRevision: 5 });

    await open();

    expect(lineage()).toBe('L9');
    expect(adoption.adoptOnOpen).toHaveBeenCalledOnce();
  });

  it('holds the editor while the copies are compared, so that nothing is typed in between', async () => {
    let finish!: (value: unknown) => void;
    adoption.adoptOnOpen.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    pagesStore.fetchPage.mockResolvedValue(legacy);

    await open();
    expect(editor().isEditable).toBe(false);

    finish({ kind: 'needs-choice' });
    await settle();
    expect(editor().isEditable).toBe(true);
  });

  it('survives an error of the comparison and goes on with the saved text', async () => {
    adoption.adoptOnOpen.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pagesStore.fetchPage.mockResolvedValue(legacy);

    await open();

    expect(editor().isEditable).toBe(true);
    expect(editor().getText()).toBe('Quarterly plan body.');
  });

  describe('is never tried', () => {
    it.each([
      ['a SYNCED page', { ...legacy, syncState: 'SYNCED', yjsLineage: 'L1' }],
      ['a canvas', { ...legacy, type: 'canvas' }],
      ['a view-only member', { ...legacy, canEdit: false }],
      ['a page of a locked workspace', legacy],
    ])('for %s', async (name, page) => {
      pagesStore.fetchPage.mockResolvedValue(page);
      pagesStore.isCiphertext.mockReturnValue(name === 'a page of a locked workspace');

      await open();

      expect(adoption.adoptOnOpen).not.toHaveBeenCalled();
    });

    it('for a page whose text exists only as state: it is converted first', async () => {
      pagesStore.fetchPage.mockResolvedValue({
        ...legacy,
        htmlContent: null,
        yjsState: { data: Array.from({ length: 40 }, (_, i) => i) },
      });

      await open();

      expect(adoption.adoptOnOpen).not.toHaveBeenCalled();
    });

    it('offline', async () => {
      pagesStore.fetchPage.mockResolvedValue(legacy);
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

      try {
        await open();
      } finally {
        online.mockRestore();
      }

      expect(adoption.adoptOnOpen).not.toHaveBeenCalled();
    });

    it('while the key of an encrypted workspace is locked', async () => {
      pagesStore.fetchPage.mockResolvedValue(legacy);
      authStore.currentOrganization = { id: 'org-1', isEncrypted: true };

      try {
        await open();
      } finally {
        authStore.currentOrganization = { id: 'org-1', isEncrypted: false };
      }

      expect(adoption.adoptOnOpen).not.toHaveBeenCalled();
    });

    it('when the fetch failed, so that nothing is known', async () => {
      pagesStore.fetchPage.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
      pagesStore.hasPageContent.mockReturnValue(true);
      pagesStore.pages.set('page-1', { ...legacy });

      await open();

      expect(adoption.adoptOnOpen).not.toHaveBeenCalled();
    });

    it('while an unsent edit of this page waits on this device', async () => {
      pagesStore.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      pagesStore.fetchPage.mockResolvedValue(legacy);
      await open();
      await type(' unsent');
      await settle(2000);
      wrapper.unmount();
      await settle();
      adoption.adoptOnOpen.mockClear();

      await open();

      expect(wrapper.find('.held-text').text()).toContain('unsent');
      expect(adoption.adoptOnOpen).not.toHaveBeenCalled();
    });
  });
});

describe('PageView after an adoption: the copy of before', () => {
  const synced = { ...legacy, syncState: 'SYNCED', yjsLineage: 'L1' };
  const orgName = () => 'librediary:ydoc:user-1:org-1/page-1';

  /** The copy of before, under the name without a history, as an old session left it. */
  async function leaveOldCopy(text: string, annotations: Record<string, string> = {}) {
    const doc = new Y.Doc();
    const persistence = await openLocalDoc(doc, {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
    });
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    for (const [key, value] of Object.entries(annotations))
      doc.getMap('annotations').set(key, value);
    await persistence.destroy();
    doc.destroy();
  }
  const names = async () => (await indexedDB.databases()).map((d) => d.name);
  beforeEach(async () => {
    // A copy that an earlier test left on the device
    for (const name of (await names()).filter((n) => n?.startsWith('librediary:ydoc:'))) {
      await new Promise((resolve) => {
        const request = indexedDB.deleteDatabase(name!);
        request.onsuccess = request.onerror = request.onblocked = () => resolve(undefined);
      });
    }
  });

  it('still offers text that only the copy of before holds, and keeps that copy', async () => {
    await leaveOldCopy('Typed before the page was live.');
    pagesStore.fetchPage.mockResolvedValue(synced);
    collab.ydoc.value = deviceCopy('Shared body.');

    await open();

    expect(wrapper.find('.held-text').text()).toContain('Typed before the page was live.');
    expect(await names()).toContain(orgName());
    // The live document got none of it
    expect(collab.ydoc.value.getXmlFragment('default').toString()).not.toContain('Typed before');
  });

  it('offers it again after a reload', async () => {
    await leaveOldCopy('Typed before the page was live.');
    pagesStore.fetchPage.mockResolvedValue(synced);
    await open();
    wrapper.unmount();
    await settle();

    await open();

    expect(wrapper.find('.held-text').text()).toContain('Typed before the page was live.');
  });

  it('removes a copy whose text the page holds and that holds no annotation', async () => {
    await leaveOldCopy('plan body.');
    pagesStore.fetchPage.mockResolvedValue(synced);

    await open();
    await settle();

    expect(wrapper.find('.held-text').exists()).toBe(false);
    expect(await names()).not.toContain(orgName());
  });

  it('keeps a copy with an annotation, even when its text is in the page', async () => {
    await leaveOldCopy('plan body.', { 'img-1': 'drawing' });
    pagesStore.fetchPage.mockResolvedValue(synced);

    await open();
    await settle();

    expect(await names()).toContain(orgName());
  });
});
