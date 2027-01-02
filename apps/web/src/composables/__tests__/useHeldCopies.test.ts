// @vitest-environment jsdom
// The guards of a scan of held copies: a copy of one page is never kept, applied or deleted
// under another page, and a scan that was replaced does nothing more.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { blockEntriesOfHtml } from '@/services/content-merge';

const service = vi.hoisted(() => ({ storeDeviceCopy: vi.fn() }));
const device = vi.hoisted(() => ({ readOld: vi.fn(), removeOld: vi.fn() }));
const hooks = vi.hoisted(() => ({
  onKey: null as null | (() => void),
  onSnapshot: null as null | (() => void),
}));
const snapshot = vi.hoisted(() => vi.fn());
vi.mock('@/services/pages.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pagesService: service,
}));
vi.mock('../useDeviceCopy', () => ({ useDeviceCopy: () => device }));
vi.mock('@/stores', () => ({
  useAuthStore: () => ({ currentOrganizationId: 'org-1', user: { id: 'u1' } }),
}));
const cipher = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../useWorkspaceCipher', async (original) =>
  (await import('@/test/cipher-mocks')).cipherMocks(original, () => {
    cipher.calls += 1;
    hooks.onKey?.();
    return { kind: 'plain' };
  })
);
vi.mock('@/services/held-index', () => ({
  markHeldCopy: vi.fn().mockResolvedValue(undefined),
  unmarkHeldCopy: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/services/page-body', () => ({
  listPageDrafts: vi.fn().mockResolvedValue([]),
  removePageDraft: vi.fn(),
}));
vi.mock('../useHeldPageText', () => ({ heldDraftTarget: () => null }));
vi.mock('@/services/live-snapshot', () => ({
  snapshotBeforeReplacing: async (...args: unknown[]) => {
    snapshot(...args);
    hooks.onSnapshot?.();
  },
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import { useHeldCopies } from '../useHeldCopies';

let wrapper: VueWrapper;
let editor: Editor;
let current = 'A';
let liveEditor: Editor | null = null;
let ydoc: Y.Doc;
let canEdit = true;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  editor = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!;
});
afterAll(() => wrapper.unmount());

function deviceDoc(text: string): Y.Doc {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  return doc;
}

beforeEach(() => {
  vi.clearAllMocks();
  cipher.calls = 0;
  hooks.onKey = null;
  hooks.onSnapshot = null;
  current = 'A';
  canEdit = true;
  liveEditor = editor;
  ydoc = new Y.Doc();
  editor.commands.setContent('<p>Shared body.</p>');
  service.storeDeviceCopy.mockResolvedValue({ stored: true });
  device.removeOld.mockResolvedValue(true);
  device.readOld.mockImplementation(async () => deviceDoc('Typed on this device.'));
});

function use() {
  return useHeldCopies({
    pageId: () => current,
    editor: () => liveEditor,
    liveDoc: () => ydoc,
    revision: () => 1,
    canEdit: () => canEdit,
  });
}

const keys = (html: string) => blockEntriesOfHtml(html, editor.schema);

/** Scan, then apply the choice "only the device text", which replaces the text of the page. */
async function scanned() {
  const held = use();
  await held.scan();
  const prompt = held.prompts.value[0]!;
  const page = keys('<p>Shared body.</p>');
  const mine = keys('<p>Typed on this device.</p>');
  const originals = new Map([...page, ...mine].map((e) => [e.key, e.json]));
  const apply = () =>
    prompt.apply(
      mine.map((e) => e.key),
      page.map((e) => e.key),
      originals
    );
  return { held, prompt, apply };
}

const text = () => editor.getText({ blockSeparator: '|' });

describe('a scan reads its page, editor and key together', () => {
  it('does nothing when the member moves to another page while the key is read', async () => {
    // The text of this device is in the page already: it would be removed without a question
    editor.commands.setContent('<p>Typed on this device.</p>');
    const held = use();
    hooks.onKey = () => {
      current = 'B';
    };
    await held.scan();
    expect(device.removeOld).not.toHaveBeenCalled();
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(held.prompts.value).toEqual([]);
  });

  it('does nothing when the editor is built again while the key is read', async () => {
    editor.commands.setContent('<p>Typed on this device.</p>');
    const held = use();
    hooks.onKey = () => {
      liveEditor = null;
    };
    await held.scan();
    expect(device.removeOld).not.toHaveBeenCalled();
  });
});

describe('the steps of an apply stop when the scan is over', () => {
  it('stops at the start when the page was left before the apply', async () => {
    const { apply } = await scanned();
    current = 'B';
    cipher.calls = 0;
    await expect(apply()).rejects.toThrow();
    // The first step does not even read the key
    expect(cipher.calls).toBe(0);
    expect(service.storeDeviceCopy).toHaveBeenCalledTimes(1);
  });

  it('stops after the key was read, before the copy is sent', async () => {
    const { apply } = await scanned();
    service.storeDeviceCopy.mockClear();
    hooks.onKey = () => {
      current = 'B';
    };
    await expect(apply()).rejects.toThrow();
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
  });

  it('stops after the copy was sent, before the page is saved as a version', async () => {
    const { apply } = await scanned();
    service.storeDeviceCopy.mockImplementationOnce(async () => {
      current = 'B';
      return { stored: true };
    });
    await expect(apply()).rejects.toThrow();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('puts nothing into the page and removes nothing when the page was left during the version', async () => {
    const { apply } = await scanned();
    hooks.onSnapshot = () => {
      current = 'B';
    };
    await expect(apply()).rejects.toThrow();
    expect(text()).toBe('Shared body.');
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  it('stops for a scan that was replaced on the same page', async () => {
    const { held, apply } = await scanned();
    service.storeDeviceCopy.mockImplementationOnce(async () => {
      held.reset();
      return { stored: true };
    });
    await expect(apply()).rejects.toThrow();
    expect(snapshot).not.toHaveBeenCalled();
    expect(text()).toBe('Shared body.');
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  it('stops for a page that was left, with the scan still the newest', async () => {
    const { apply } = await scanned();
    service.storeDeviceCopy.mockImplementationOnce(async () => {
      current = 'B';
      return { stored: true };
    });
    await expect(apply()).rejects.toThrow();
    expect(text()).toBe('Shared body.');
  });

  it('applies and removes the copy of the page when nothing moved', async () => {
    const { apply } = await scanned();
    await apply();
    expect(text()).toBe('Typed on this device.');
    expect(device.removeOld).toHaveBeenCalledWith('A');
    expect(service.storeDeviceCopy.mock.calls.every((call) => call[1] === 'A')).toBe(true);
  });
});

describe('a member who can only read', () => {
  it('does not delete a copy of the page that was left, when the old button is pressed', async () => {
    canEdit = false;
    const held = use();
    await held.scan();
    const copy = held.viewOnly.value[0]!;
    current = 'B';
    await expect(copy.remove()).rejects.toThrow();
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  it('deletes the copy of its own page', async () => {
    canEdit = false;
    const held = use();
    await held.scan();
    await held.viewOnly.value[0]!.remove();
    expect(device.removeOld).toHaveBeenCalledWith('A');
  });
});
