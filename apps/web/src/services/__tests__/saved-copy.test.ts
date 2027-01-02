// @vitest-environment jsdom
// Saved copies (LD-37.1): read one in each stored form, and bring one back into a live page that a
// second member has open. The page as it is now is kept first; if that fails, nothing changes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/vue-3';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { ApiError } from '@/services/api';
import { blockEntriesOfDocument, blockEntriesOfHtml } from '../content-merge';
import { CANVAS_MAP } from '../unite-maps';
import type { SavedCopySummary } from '../pages.service';
import { sealEnvelopeState } from '../e2ee-doc';
import type { EntryCipher } from '../entry-cipher';
import { OTHER_KEY, cipherOf, holds, relayServer } from '@/test/envelope-pages';
import { body, paragraph } from '@/test/yjs-pages';

const service = vi.hoisted(() => ({ readSavedCopy: vi.fn(), storeDeviceCopy: vi.fn() }));
vi.mock('@/services/pages.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pagesService: service,
}));
const sealing = vi.hoisted(() => ({ cipher: null as EntryCipher | null }));
const key = vi.hoisted(() => ({ state: { kind: 'plain' } as Record<string, unknown> }));
vi.mock('@/composables/useWorkspaceCipher', async (importOriginal) => ({
  ...(await (
    await import('@/test/cipher-mocks')
  ).cipherMocks(importOriginal, () => key.state as WorkspaceKeyState)),
  workspaceEntryCipher: async () => sealing.cipher,
}));
const encryption = vi.hoisted(() => ({
  decryptContent: vi.fn(),
  decryptBinary: vi.fn(),
  encryptBinary: vi.fn(),
  encryptContent: vi.fn(),
}));
vi.mock('@/composables/useEncryption', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  onKeysCleared: vi.fn(),
  useEncryption: () => encryption,
}));
const versions = vi.hoisted(() => ({ getVersion: vi.fn(), getVersionState: vi.fn() }));
vi.mock('@/services', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  versionsService: versions,
}));

import { readVersionContent } from '../version-content';
import type { PageVersion } from '..';
import {
  readSavedCopy,
  restoreIntoLivePage,
  restoreVersionIntoLivePage,
  StaleRestoreError,
  type LivePage,
} from '../saved-copy';
import { WorkspaceLockedError, type WorkspaceKeyState } from '@/composables/useWorkspaceCipher';

const SUMMARY: SavedCopySummary = {
  id: 'copy-1',
  kind: 'SERVER_HTML',
  reason: 'ADOPTION',
  payloadFormat: 'HTML_PLAIN',
  deviceLabel: null,
  createdAt: '2026-12-06T10:00:00.000Z',
  createdBy: null,
  size: 10,
};
const b64 = (data: string | Uint8Array) =>
  btoa(String.fromCharCode(...(typeof data === 'string' ? new TextEncoder().encode(data) : data)));

let wrapper: VueWrapper;
let editor: Editor;
let live: Y.Doc;
let other: Y.Doc;

beforeEach(async () => {
  vi.clearAllMocks();
  key.state = { kind: 'plain' };
  setActivePinia(createPinia());
  live = new Y.Doc();
  other = new Y.Doc();
  // The second member: every update of the live document reaches it, as over the provider
  live.on('update', (update: Uint8Array) => Y.applyUpdate(other, update));
  wrapper = mount(TiptapEditor, {
    props: { collaborative: true, ydoc: live, provider: null },
    global: { plugins: [i18n], stubs: { Teleport: true } },
  });
  await flushPromises();
  editor = (wrapper.vm as unknown as { editor: Editor }).editor;
  editor.commands.setContent('<p>Shared body.</p><p>Second paragraph.</p>');
  service.storeDeviceCopy.mockResolvedValue({ stored: true, id: 'kept' });
});
afterEach(() => wrapper.unmount());

const page = (): LivePage => ({
  orgId: 'org-1',
  pageId: 'page-1',
  editor,
  doc: live,
  current: () => true,
});
const textOf = (doc: Y.Doc) => doc.getXmlFragment('default').toString();
const htmlCopy = (html: string) => {
  service.readSavedCopy.mockResolvedValue({ format: 'HTML_PLAIN', payload: b64(html) });
  return readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema);
};

/** The plan of a restore: `chosen` absent replaces the page with the copy. */
function planOf(copy: Awaited<ReturnType<typeof htmlCopy>>, chosen?: string[]) {
  if (copy.kind !== 'text' || !copy.blocks) throw new Error('No blocks');
  const now = blockEntriesOfDocument(editor.state.doc);
  return {
    compared: now.map((entry) => entry.key),
    chosen: chosen ?? copy.blocks.map((entry) => entry.key),
    originals: new Map([...copy.blocks, ...now].map((entry) => [entry.key, entry.json])),
    copyDoc: copy.doc,
  };
}

describe('readSavedCopy', () => {
  it('reads HTML as text and blocks', async () => {
    const read = await htmlCopy('<p>Old text.</p>');

    expect(read).toMatchObject({
      kind: 'text',
      text: 'Old text.',
      doc: null,
      html: '<p>Old text.</p>',
    });
    expect(read.kind === 'text' && read.blocks).toEqual(
      blockEntriesOfHtml('<p>Old text.</p>', editor.schema)
    );
    expect(service.readSavedCopy).toHaveBeenCalledWith('org-1', 'page-1', 'copy-1');
  });

  it('reads a Yjs state with its document', async () => {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('From a laptop.')]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    service.readSavedCopy.mockResolvedValue({
      format: 'YJS_PLAIN',
      payload: b64(Y.encodeStateAsUpdate(doc)),
    });

    const read = await readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema);

    expect(read).toMatchObject({ kind: 'text', text: 'From a laptop.' });
    expect(read.kind === 'text' && read.html).toContain('From a laptop.');
    expect(read.kind === 'text' && read.doc).toBeInstanceOf(Y.Doc);
  });

  it('opens an envelope and sealed Yjs with the workspace key', async () => {
    const workspaceKey = new Uint8Array([7]);
    key.state = { kind: 'key', key: workspaceKey, keyEpoch: 1 };
    encryption.decryptContent.mockResolvedValue('<p>Opened.</p>');
    service.readSavedCopy.mockResolvedValue({ format: 'HTML_ENVELOPE', payload: b64('sealed') });

    const read = await readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema);

    expect(read).toMatchObject({ kind: 'text', text: 'Opened.' });
    expect(encryption.decryptContent).toHaveBeenCalledWith('sealed', workspaceKey);
  });

  it('fetches nothing in a locked workspace', async () => {
    key.state = { kind: 'locked' };

    expect(await readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema)).toEqual({
      kind: 'locked',
    });
    expect(service.readSavedCopy).not.toHaveBeenCalled();
  });

  it.each([
    ['PAGE_READ_ONLY', 'editors-only'],
    ['SAVED_COPY_UNREADABLE', 'unreadable'],
  ])('answers %s as unreadable (%s)', async (code, why) => {
    service.readSavedCopy.mockRejectedValue(new ApiError(code, 'x'));

    expect(await readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema)).toEqual({
      kind: 'unreadable',
      why,
    });
  });

  it('cannot read sealed content in a workspace with no key', async () => {
    service.readSavedCopy.mockResolvedValue({ format: 'HTML_ENVELOPE', payload: b64('sealed') });

    expect(await readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema)).toEqual({
      kind: 'unreadable',
      why: 'unreadable',
    });
  });

  it('passes on any other failure', async () => {
    service.readSavedCopy.mockRejectedValue(new ApiError('PAGE_NO_ACCESS', 'x'));

    await expect(readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema)).rejects.toThrow();
  });
});

describe('restoreIntoLivePage', () => {
  it('replaces the page, keeps the page as it was first, and reaches the second member', async () => {
    const copy = await htmlCopy('<p>Old text.</p>');
    service.storeDeviceCopy.mockImplementation(async () => {
      // Kept before anything changed
      expect(editor.getText()).toContain('Shared body.');
      return { stored: true };
    });

    const skipped = await restoreIntoLivePage(page(), planOf(copy));

    expect(skipped).toBe(0);
    expect(editor.getText()).toBe('Old text.');
    expect(textOf(other)).toBe(textOf(live));
    expect(textOf(other)).toContain('Old text.');
    expect(textOf(other)).not.toContain('Shared body.');
    const [, , request] = service.storeDeviceCopy.mock.calls[0]!;
    expect(request).toMatchObject({ format: 'YJS_PLAIN', reason: 'RESTORE' });
    const kept = new Y.Doc();
    Y.applyUpdate(
      kept,
      Uint8Array.from(atob(request.payload), (c) => c.charCodeAt(0))
    );
    expect(textOf(kept)).toContain('Shared body.');
  });

  it('applies the choices of the compare screen as one edit', async () => {
    const copy = await htmlCopy('<p>Old text.</p>');
    const now = blockEntriesOfDocument(editor.state.doc).map((entry) => entry.key);
    const copyKeys = copy.kind === 'text' ? copy.blocks!.map((entry) => entry.key) : [];
    let transactions = 0;
    editor.on('transaction', () => (transactions += 1));

    await restoreIntoLivePage(page(), planOf(copy, [...now, ...copyKeys]));

    expect(transactions).toBe(1);
    expect(editor.getText()).toContain('Shared body.');
    expect(editor.getText()).toContain('Old text.');
    expect(textOf(other)).toContain('Old text.');
  });

  it('changes nothing when the page cannot be kept first', async () => {
    const copy = await htmlCopy('<p>Old text.</p>');
    const before = textOf(live);
    service.storeDeviceCopy.mockRejectedValue(new ApiError('DEVICE_COPY_STORAGE_FULL', 'x'));

    await expect(restoreIntoLivePage(page(), planOf(copy))).rejects.toThrow();

    expect(textOf(live)).toBe(before);
    expect(textOf(other)).toBe(before);
  });

  it('changes nothing in a locked workspace', async () => {
    const copy = await htmlCopy('<p>Old text.</p>');
    const before = textOf(live);
    key.state = { kind: 'locked' };

    await expect(restoreIntoLivePage(page(), planOf(copy))).rejects.toBeInstanceOf(
      WorkspaceLockedError
    );

    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(textOf(live)).toBe(before);
  });

  it('unites the canvas elements of a Yjs copy', async () => {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Drawn page.')]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    doc.getMap(CANVAS_MAP).set('shape-1', { id: 'shape-1', type: 'rect', x: 1 });
    service.readSavedCopy.mockResolvedValue({
      format: 'YJS_PLAIN',
      payload: b64(Y.encodeStateAsUpdate(doc)),
    });
    const copy = await readSavedCopy('org-1', 'page-1', SUMMARY, editor.schema);

    await restoreIntoLivePage(page(), planOf(copy));

    expect(other.getMap(CANVAS_MAP).get('shape-1')).toEqual({ id: 'shape-1', type: 'rect', x: 1 });
  });
});

describe('restoreIntoLivePage on a canvas', () => {
  const element = (id: string, x: number) => ({ id, type: 'sticky', x, y: 0, text: id });
  let canvas: Y.Doc;
  let viewer: Y.Doc;

  beforeEach(() => {
    canvas = new Y.Doc();
    viewer = new Y.Doc();
    canvas.on('update', (update: Uint8Array) => Y.applyUpdate(viewer, update));
    canvas.getMap(CANVAS_MAP).set('now', element('now', 5));
  });

  const board = (current = () => true): LivePage => ({
    orgId: 'org-1',
    pageId: 'canvas-1',
    editor: null,
    doc: canvas,
    current,
  });
  async function canvasCopy() {
    const doc = new Y.Doc();
    doc.getMap(CANVAS_MAP).set('gone', element('gone', 40));
    service.readSavedCopy.mockResolvedValue({
      format: 'YJS_PLAIN',
      payload: b64(Y.encodeStateAsUpdate(doc)),
    });
    const copy = await readSavedCopy('org-1', 'canvas-1', SUMMARY, null);
    if (copy.kind !== 'text' || !copy.doc) throw new Error('No Yjs copy');
    return { compared: [], chosen: [], originals: new Map(), copyDoc: copy.doc };
  }

  it('keeps the canvas first, then adds the elements of the copy for every member', async () => {
    const plan = await canvasCopy();
    service.storeDeviceCopy.mockImplementation(async () => {
      expect(canvas.getMap(CANVAS_MAP).has('gone')).toBe(false);
      return { stored: true };
    });

    expect(await restoreIntoLivePage(board(), plan)).toBe(0);

    // Added: nothing is removed
    expect(viewer.getMap(CANVAS_MAP).get('gone')).toEqual(element('gone', 40));
    expect(viewer.getMap(CANVAS_MAP).get('now')).toEqual(element('now', 5));
    const [, pageId, request] = service.storeDeviceCopy.mock.calls[0]!;
    expect(pageId).toBe('canvas-1');
    expect(request).toMatchObject({ reason: 'RESTORE' });
    const kept = new Y.Doc();
    Y.applyUpdate(
      kept,
      Uint8Array.from(atob(request.payload), (c) => c.charCodeAt(0))
    );
    expect([...kept.getMap(CANVAS_MAP).keys()]).toEqual(['now']);
  });

  it('changes nothing when the canvas cannot be kept first', async () => {
    const plan = await canvasCopy();
    service.storeDeviceCopy.mockRejectedValue(new ApiError('DEVICE_COPY_STORAGE_FULL', 'x'));

    await expect(restoreIntoLivePage(board(), plan)).rejects.toThrow();

    expect(viewer.getMap(CANVAS_MAP).has('gone')).toBe(false);
  });

  it('changes nothing in a locked workspace', async () => {
    const plan = await canvasCopy();
    key.state = { kind: 'locked' };

    await expect(restoreIntoLivePage(board(), plan)).rejects.toBeInstanceOf(WorkspaceLockedError);

    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(canvas.getMap(CANVAS_MAP).has('gone')).toBe(false);
  });

  it('changes nothing when the member left the canvas meanwhile', async () => {
    const plan = await canvasCopy();
    let open = true;
    service.storeDeviceCopy.mockImplementation(async () => {
      open = false;
      return { stored: true };
    });

    await expect(
      restoreIntoLivePage(
        board(() => open),
        plan
      )
    ).rejects.toBeInstanceOf(StaleRestoreError);

    expect(canvas.getMap(CANVAS_MAP).has('gone')).toBe(false);
  });

  it('refuses a canvas restore with no Yjs copy', async () => {
    await expect(
      restoreIntoLivePage(board(), {
        compared: [],
        chosen: [],
        originals: new Map(),
        copyDoc: null,
      })
    ).rejects.toThrow('needs the Yjs copy');

    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
  });
});

describe('restoreVersionIntoLivePage', () => {
  const listed = (hasSavedText: boolean) =>
    ({ id: 'v-1', pageId: 'page-1', version: 1, hasSavedText }) as PageVersion;
  const notes = (doc: Y.Doc) => Object.fromEntries(doc.getMap('annotations').entries());

  /** An older version: a Yjs state with its body and one note of its own. */
  function olderVersion() {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Version text.')]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    doc.getMap('annotations').set('block-1|note-v', '{"id":"note-v"}');
    versions.getVersionState.mockResolvedValue({ state: b64(Y.encodeStateAsUpdate(doc)) });
    return readVersionContent('org-1', 'page-1', listed(false), editor.schema);
  }

  async function restore(read: Awaited<ReturnType<typeof olderVersion>>) {
    if (read.kind !== 'text' || !read.blocks) throw new Error('No blocks');
    return restoreVersionIntoLivePage(page(), { blocks: read.blocks, doc: read.doc });
  }

  it('brings an older version back for the second member, and unites the notes', async () => {
    live.getMap('annotations').set('block-2|note-live', '{"id":"note-live"}');
    service.storeDeviceCopy.mockImplementation(async () => {
      expect(editor.getText()).toContain('Shared body.');
      return { stored: true };
    });

    expect(await restore(await olderVersion())).toBe(0);

    expect(editor.getText()).toBe('Version text.');
    expect(textOf(other)).toBe(textOf(live));
    expect(textOf(other)).not.toContain('Shared body.');
    // The page's own note stays; the version's note is added
    expect(notes(other)).toEqual({
      'block-2|note-live': '{"id":"note-live"}',
      'block-1|note-v': '{"id":"note-v"}',
    });
    const [, , request] = service.storeDeviceCopy.mock.calls[0]!;
    expect(request).toMatchObject({ reason: 'RESTORE' });
  });

  it('brings a version with saved text back as one edit', async () => {
    versions.getVersion.mockResolvedValue({
      htmlContent: '<p>Saved words.</p><p>Second paragraph.</p>',
    });
    const read = await readVersionContent('org-1', 'page-1', listed(true), editor.schema);
    let transactions = 0;
    editor.on('transaction', () => (transactions += 1));

    await restore(read);

    expect(transactions).toBe(1);
    expect(editor.getText()).toBe('Saved words.\n\nSecond paragraph.');
    expect(textOf(other)).toBe(textOf(live));
    expect(versions.getVersionState).not.toHaveBeenCalled();
  });

  it('changes nothing when the page cannot be kept first', async () => {
    const read = await olderVersion();
    const before = textOf(live);
    service.storeDeviceCopy.mockRejectedValue(new ApiError('DEVICE_COPY_STORAGE_FULL', 'x'));

    await expect(restore(read)).rejects.toThrow();

    expect(textOf(live)).toBe(before);
    expect(notes(live)).toEqual({});
  });

  it('refuses a canvas: it has no blocks', async () => {
    await expect(
      restoreVersionIntoLivePage({ ...page(), editor: null }, { blocks: [], doc: null })
    ).rejects.toThrow('editor');
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
  });
});

describe('a version of a page that syncs sealed entries', () => {
  const sealedVersion = (hasSavedText: boolean) =>
    ({ id: 'v-1', pageId: 'page-1', version: 1, hasSavedText, yjsFormat: 2 }) as PageVersion;
  const notes = (doc: Y.Doc) => Object.fromEntries(doc.getMap('annotations').entries());
  const MARKER = 'ZEBRA-VERSION-MARKER';
  let net: ReturnType<typeof relayServer>;

  beforeEach(() => {
    net = relayServer();
    sealing.cipher = cipherOf();
    key.state = { kind: 'key', key: new Uint8Array(32).fill(7), keyEpoch: 1 };
    encryption.encryptBinary.mockResolvedValue({ sealed: new Uint8Array([9]), keyEpoch: 1 });
    encryption.encryptContent.mockResolvedValue({ sealed: 'sealed', keyEpoch: 1 });
  });
  afterEach(() => net.stopAll());

  /** The server holds a version with a body and a note, as sealed entries. */
  async function store(cipher = cipherOf()) {
    const doc = new Y.Doc();
    body(doc).insert(0, [paragraph(MARKER)]);
    doc.getMap('annotations').set('block-1|note-v', '{"id":"note-v"}');
    const state = await sealEnvelopeState(Y.encodeStateAsUpdate(doc), cipher);
    versions.getVersionState.mockResolvedValue({ state: b64(state), yjsFormat: 2 });
  }
  const read = (hasSavedText = false) =>
    readVersionContent('org-1', 'page-1', sealedVersion(hasSavedText), editor.schema);

  it.each([false, true])(
    'comes back with its notes for each member, and stays (saved text: %s)',
    async (hasSavedText) => {
      await store();
      const mine = net.client({ inner: live });
      const theirs = net.client();
      await net.settle();

      const version = await read(hasSavedText);
      if (version.kind !== 'text' || !version.blocks) throw new Error('No blocks');
      expect(version).toMatchObject({ text: MARKER, restorable: true });
      await restoreVersionIntoLivePage(page(), { blocks: version.blocks, doc: version.doc });
      // The other member types before the restore reaches them
      body(theirs.inner).push([paragraph('Typed meanwhile')]);
      await net.settle();

      expect(textOf(theirs.inner)).toBe(textOf(mine.inner));
      for (const text of [MARKER, 'Typed meanwhile']) {
        expect(textOf(theirs.inner)).toContain(text);
      }
      expect(textOf(theirs.inner)).not.toContain('Shared body.');
      // A reload: only what the server holds
      const later = net.client();
      await net.settle();
      expect(textOf(later.inner)).toBe(textOf(mine.inner));
      expect(notes(later.inner)).toEqual({ 'block-1|note-v': '{"id":"note-v"}' });
      expect(holds(Y.encodeStateAsUpdate(net.server), MARKER)).toBe(false);
      // The saved text has no notes, so it is not what comes back
      expect(versions.getVersion).not.toHaveBeenCalled();
    }
  );

  it('with a part that does not open is for reading only: a restore would remove that part', async () => {
    await store(cipherOf(OTHER_KEY));
    expect(await read()).toMatchObject({
      kind: 'text',
      incomplete: true,
      restorable: false,
      blocks: null,
      doc: null,
    });
  });

  it('shows its saved text to a member who may only read', async () => {
    versions.getVersionState.mockRejectedValue(new ApiError('PAGE_READ_ONLY', 'x'));
    expect(await read(false)).toEqual({ kind: 'unreadable' });
    versions.getVersion.mockResolvedValue({ htmlContent: '<p>Saved words.</p>' });
    expect(await read(true)).toMatchObject({ kind: 'text', text: 'Saved words.' });
  });

  it('is not fetched while the workspace is locked, and not shown when it locks meanwhile', async () => {
    key.state = { kind: 'locked' };
    expect(await read()).toEqual({ kind: 'locked' });
    expect(versions.getVersionState).not.toHaveBeenCalled();
    key.state = { kind: 'key', key: new Uint8Array(32), keyEpoch: 1 };
    sealing.cipher = null;
    await store();
    expect(await read()).toEqual({ kind: 'locked' });
  });

  it('of an unknown format is refused', async () => {
    versions.getVersionState.mockResolvedValue({ state: 'AQID', yjsFormat: 3 });
    await expect(read()).rejects.toThrow('sealed entries');
  });
});
