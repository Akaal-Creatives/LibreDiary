// @vitest-environment jsdom
// A page and a canvas of a workspace with content format 2, as the views show them: real
// stores, real keys, real editors. Only the server is in memory.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { hub } from '@/test/fake-hub';

vi.mock('@hocuspocus/provider', async () => ({
  HocuspocusProvider: (await import('@/test/fake-hub')).FakeProvider,
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), currentRoute: { value: { fullPath: '/' } } }),
  useRoute: () => ({ params: {} }),
}));
vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.stubEnv('VITE_API_URL', 'http://localhost:3000');

import PageView from '../PageView.vue';
import CanvasView from '../CanvasView.vue';
import { useEncryption } from '@/composables/useEncryption';
import { closeLocalDb } from '@/services/local-db';
import { useAuthStore } from '@/stores/auth';
import { ORG, signIn, unlockWith } from '@/test/encrypted-workspace';
import { holds, textOf } from '@/test/envelope-pages';
import { edit } from '@/test/yjs-pages';
import { EnvelopeSession } from '@/services/envelope-session';
import { workspaceEntryCipher } from '@/composables/useWorkspaceCipher';

const MARKER = 'ZEBRA-MARKER-7f3a';
const bodies: string[] = [];
let wrapper: VueWrapper;
/** The answer to a request that stores a device copy. */
let storeCopy: () => Promise<Response>;

function answer(url: string) {
  if (url.includes('ws-token')) return { token: 't', expiresIn: 300_000 };
  if (/\/pages\/page-1(\?.*)?$/.test(url)) {
    const page = { id: 'page-1', organizationId: ORG, title: 'Plan', htmlContent: null };
    return { page: { ...page, syncState: 'SYNCED', yjsLineage: 'L1', canEdit: true } };
  }
  return { count: 0, pages: [], comments: [] };
}

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  bodies.length = 0;
  storeCopy = async () => Response.json({ success: true, data: { stored: true } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) bodies.push(String(init.body));
      if (String(input).includes('/device-copies') && init?.method === 'POST') return storeCopy();
      return Response.json({ success: true, data: answer(String(input)) });
    })
  );
  setActivePinia(createPinia());
  hub.reset();
  signIn({ [ORG]: { isEncrypted: true, hasFileKeys: true, contentFormat: 2 } });
  useAuthStore().entryMaxBytes = 100_000;
  await unlockWith();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  wrapper.unmount();
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 50));
  hub.reset();
  vi.restoreAllMocks();
  await closeLocalDb();
  vi.unstubAllGlobals();
});

/** Another member, who works on the document of the server itself. */
async function otherMember(server: Y.Doc, format: number) {
  if (format === 1) {
    return { inner: server, sent: async () => undefined, end: () => undefined };
  }
  const session = await EnvelopeSession.open({
    key: 'other',
    cipher: () => workspaceEntryCipher(ORG),
    maxEntryBytes: 100_000,
    readOnly: false,
    openLocal: async (envelope) => {
      Y.applyUpdate(envelope, Y.encodeStateAsUpdate(server), 'hub');
      return null;
    },
    settings: { batchMs: 1, maxWaitMs: 1 },
  });
  const up = (update: Uint8Array, origin: unknown) => {
    if (origin !== 'hub') Y.applyUpdate(server, update, 'other');
  };
  const down = (update: Uint8Array, origin: unknown) => {
    if (origin !== 'other') Y.applyUpdate(session.envelope, update, 'hub');
  };
  session.envelope.on('update', up);
  server.on('update', down);
  return {
    inner: session.inner,
    sent: () => vi.waitFor(() => expect(session.unsyncedCount).toBeLessThanOrEqual(1)),
    end: () => {
      server.off('update', down);
      session.abort();
    },
  };
}

const stubs = { Teleport: true, ShareModal: true, CommentsPanel: true, VersionHistoryModal: true };
const entries = () => hub.doc(`${ORG}/page-1/L1/e2ee2`).getArray(ENVELOPE_ARRAY).length;
const editor = () =>
  (wrapper.findComponent({ name: 'TiptapEditor' }).vm as unknown as { editor: Editor }).editor;

async function openPage() {
  wrapper = mount(PageView, { props: { pageId: 'page-1' }, global: { stubs } });
  await vi.waitFor(() => {
    expect(wrapper.findComponent({ name: 'TiptapEditor' }).exists()).toBe(true);
    expect(editor().isEditable).toBe(true);
  }, 4000);
  await vi.waitFor(() => expect(hub.open()).toHaveLength(1));
}

describe('PageView', () => {
  it('sends what is typed sealed, and a lock takes the text off the screen', async () => {
    await openPage();
    editor().commands.insertContent(MARKER);
    await vi.waitFor(() => expect(entries()).toBeGreaterThan(0), 3000);
    expect(wrapper.html()).toContain(MARKER);

    useEncryption().clearKeys();
    await flushPromises();
    expect(wrapper.html()).not.toContain(MARKER);
    expect(wrapper.find('[contenteditable="true"].ProseMirror').exists()).toBe(false);
    expect(hub.open()).toHaveLength(0);

    // Also the saved copy for search, which would go out a few seconds later
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(bodies.join()).not.toContain(MARKER);
    expect(hub.sent.some((part) => holds(part, MARKER))).toBe(false);
  }, 15_000);

  it('shows the locked state when there is no key, and connects to nothing', async () => {
    useEncryption().clearKeys();
    wrapper = mount(PageView, { props: { pageId: 'page-1' }, global: { stubs } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(hub.providers).toHaveLength(0);
    expect(wrapper.text()).toContain('lock');
    expect(wrapper.find('[contenteditable="true"].ProseMirror').exists()).toBe(false);
  });
});

describe('PageView after a long time offline', () => {
  const words = () => editor().getText({ blockSeparator: '|' });
  const docOf = (format: number) => hub.doc(`${ORG}/page-1/L1${format === 2 ? '/e2ee2' : ''}`);

  // Both formats have this path. Format 1 is here because the text was there twice before
  it.each([1, 2])(
    'asks about a clash, and the page has each text once (format %i)',
    async (format) => {
      signIn({ [ORG]: { isEncrypted: true, hasFileKeys: true, contentFormat: format } });
      await openPage();
      editor().commands.setContent('<p>one</p><p>two</p><p>three</p>');
      // Others start from the same page
      await vi.waitFor(() => expect(docOf(format).store.clients.size).toBeGreaterThan(0), 3000);
      const other = await otherMember(docOf(format), format);
      await vi.waitFor(() => expect(textOf(other.inner)).toContain('three'), 3000);
      await new Promise((resolve) => setTimeout(resolve, 2500)); // the base is kept

      hub.goOffline();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
      const from = editor().state.doc.child(0).nodeSize;
      editor().commands.insertContentAt({ from: from + 1, to: from + 4 }, 'by me');
      hub.online = true;
      hub.delayMs = 300;
      edit(other.inner, 1, 'by others');
      await other.sent();
      // The first try fails. While a try runs, the editor takes no text; after it, it does
      const editableDuring: boolean[] = [];
      const goodAnswer = storeCopy;
      const answers = [async () => Response.json({ success: false }, { status: 500 }), goodAnswer];
      storeCopy = async () => {
        editableDuring.push(editor().isEditable);
        return answers.shift()!();
      };
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(editableDuring).toEqual([false]), 8000);
      await vi.waitFor(() => expect(editor().isEditable).toBe(true));
      window.dispatchEvent(new Event('online'));

      await vi.waitFor(() => expect(words()).toBe('one|by others|three'), 8000);
      await vi.waitFor(() => expect(wrapper.text()).toContain('while you were offline'), 4000);
      expect(words()).toBe('one|by others|three');
      expect(textOf(other.inner)).not.toContain('by me');
      expect(editableDuring).toEqual([false, false]);
      await vi.waitFor(() => expect(editor().isEditable).toBe(true));
      other.end();
    },
    30_000
  );
});

describe('CanvasView', () => {
  const canvas = () => wrapper.findComponent({ name: 'WhiteboardCanvas' });

  it('syncs the elements sealed, and a lock takes them off the screen', async () => {
    wrapper = mount(CanvasView, {
      props: { canvasId: 'page-1' },
      global: {
        stubs: {
          ...stubs,
          WhiteboardCanvas: { name: 'WhiteboardCanvas', props: ['readOnly'], template: '<div/>' },
        },
      },
    });
    await vi.waitFor(() => expect(hub.open()).toHaveLength(1), 4000);
    await vi.waitFor(() => expect(canvas().props('readOnly')).toBe(false));
    useEncryption().clearKeys();
    await flushPromises();
    expect(hub.open()).toHaveLength(0);
    expect(canvas().props('readOnly')).toBe(true);
    expect(wrapper.text()).toContain('lock');
  });
});
