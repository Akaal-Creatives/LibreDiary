// @vitest-environment jsdom
// Tests for GitHub #315: a page with htmlContent but no Yjs content must open
// with its content. The seed parses HTML, so these tests run under jsdom.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { ref, shallowRef, defineComponent, nextTick } from 'vue';
import * as Y from 'yjs';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';

const mockPagesStore = vi.hoisted(() => ({
  fetchPage: vi.fn(),
  setCurrentPage: vi.fn(),
  expandToPage: vi.fn(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  currentPage: null as any,
  updatePageData: vi.fn(),
  trashPage: vi.fn(),
  hasPageContent: vi.fn().mockReturnValue(false),
}));

const mockAuthStore = vi.hoisted(() => ({
  currentOrganizationId: 'org-1',
  currentOrganization: { id: 'org-1', isEncrypted: false },
  user: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
}));

// The editor instance the TiptapEditor stub exposes; null means "not created yet"
const editorHolder = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  current: null as any,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let collab: Record<string, any>;
let collabOptions: { onSynced?: () => void } = {};

/** Mark the doc synced and fire onSynced, as useCollaboration does. */
function sync() {
  collab.isSynced.value = true;
  collabOptions.onSynced?.();
}

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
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
  useCollaboration: (options: { onSynced?: () => void }) => {
    collabOptions = options;
    return collab;
  },
  useMarkdownExport: () => ({ downloadAsMarkdown: vi.fn(), importFromFile: vi.fn() }),
}));

vi.mock('@/components/editor', () => ({
  TiptapEditor: defineComponent({
    name: 'TiptapEditor',
    props: {
      modelValue: { type: String, default: '' },
      collaborative: Boolean,
      ydoc: { type: Object, default: null },
      provider: { type: Object, default: null },
      providerSynced: Boolean,
    },
    emits: ['update:modelValue'],
    setup(_props, { expose }) {
      expose({
        get editor() {
          return editorHolder.current.value;
        },
        editorMode: 'wysiwyg',
      });
      return {};
    },
    template: '<div class="stub-tiptap-editor" />',
  }),
  AiBubbleMenu: { name: 'AiBubbleMenu', template: '<div />', props: ['editor'] },
}));

vi.mock('@/services/comments.service', () => ({
  commentsService: { getCommentCount: vi.fn().mockResolvedValue(0) },
}));

vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/EmojiPicker.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/PageCoverImage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/skeletons/EditorSkeleton.vue', () => ({ default: { template: '<div />' } }));

import PageView from '../PageView.vue';

const schema = getSchema([StarterKit]);
const fakeEditor = { schema };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function textOf(doc: Y.Doc): string {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).textContent;
}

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

describe('PageView — seed from htmlContent (#315)', () => {
  let ydoc: Y.Doc;

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    ydoc = new Y.Doc();
    editorHolder.current = shallowRef(fakeEditor);
    collab = {
      isConnected: ref(true),
      isSynced: ref(false),
      connectionError: ref<string | null>(null),
      connectedUsers: ref([]),
      ydoc: shallowRef<Y.Doc | null>(ydoc),
      provider: shallowRef(null),
      disconnect: vi.fn(),
    };
    mockAuthStore.currentOrganization = { id: 'org-1', isEncrypted: false };
    mockPagesStore.fetchPage.mockResolvedValue({
      title: 'Saved page',
      htmlContent: '<p>Saved body</p>',
    });
  });

  it('seeds the doc when sync happens before fetchPage resolves', async () => {
    const fetch = deferred<{ title: string; htmlContent: string }>();
    mockPagesStore.fetchPage.mockReturnValue(fetch.promise);

    mountPage();
    sync(); // the server sent an empty doc first
    await nextTick();
    expect(ydoc.getXmlFragment('default').length).toBe(0);

    fetch.resolve({ title: 'Saved page', htmlContent: '<p>Saved body</p>' });
    await flushPromises();

    expect(textOf(ydoc)).toBe('Saved body');
  });

  it('seeds the doc when the editor is created after sync and fetch', async () => {
    editorHolder.current.value = null;
    mountPage();
    sync();
    await flushPromises();
    expect(ydoc.getXmlFragment('default').length).toBe(0);

    editorHolder.current.value = fakeEditor;
    await flushPromises();

    expect(textOf(ydoc)).toBe('Saved body');
  });

  it('does not seed before the doc is synced', async () => {
    mountPage();
    await flushPromises();

    expect(ydoc.getXmlFragment('default').length).toBe(0);
  });

  it('keeps the server content when the synced doc is not empty', async () => {
    Y.applyUpdate(ydoc, seededUpdate('<p>Server content</p>'));

    mountPage();
    sync();
    await flushPromises();

    expect(textOf(ydoc)).toBe('Server content');
  });

  it('seeds only once per page load', async () => {
    mountPage();
    sync();
    await flushPromises();
    expect(textOf(ydoc)).toBe('Saved body');

    // A resync must not insert the HTML a second time
    collab.isSynced.value = false;
    await nextTick();
    ydoc.getXmlFragment('default').delete(0, ydoc.getXmlFragment('default').length);
    sync();
    await flushPromises();

    expect(ydoc.getXmlFragment('default').length).toBe(0);
  });

  it('does not seed the HTML of a page the user already left', async () => {
    const oldFetch = deferred<{ title: string; htmlContent: string }>();
    mockPagesStore.fetchPage.mockReturnValueOnce(oldFetch.promise).mockResolvedValueOnce({
      title: 'Second page',
      htmlContent: '<p>Second body</p>',
    });

    const wrapper = mountPage('page-1');
    await wrapper.setProps({ pageId: 'page-2' });
    sync();
    await flushPromises();
    expect(textOf(ydoc)).toBe('Second body');

    oldFetch.resolve({ title: 'First page', htmlContent: '<p>First body</p>' });
    await flushPromises();

    expect(textOf(ydoc)).toBe('Second body');
  });

  it('seeds decrypted HTML in an encrypted workspace', async () => {
    mockAuthStore.currentOrganization = { id: 'org-1', isEncrypted: true };

    mountPage();
    sync();
    await flushPromises();

    expect(textOf(ydoc)).toBe('Saved body');
  });

  it('never seeds ciphertext from a locked encrypted workspace', async () => {
    mockAuthStore.currentOrganization = { id: 'org-1', isEncrypted: true };
    mockPagesStore.fetchPage.mockResolvedValue({
      title: 'Locked',
      htmlContent: 'dGhpcyBpcyBjaXBoZXJ0ZXh0',
    });

    mountPage();
    sync();
    await flushPromises();

    expect(ydoc.getXmlFragment('default').length).toBe(0);
  });
});

/** A Yjs update that holds the given HTML, as another client would write it. */
function seededUpdate(html: string): Uint8Array {
  const other = new Y.Doc();
  const fragment = other.getXmlFragment('default');
  const para = new Y.XmlElement('paragraph');
  para.insert(0, [new Y.XmlText(html.replace(/<[^>]+>/g, ''))]);
  fragment.insert(0, [para]);
  return Y.encodeStateAsUpdate(other);
}
