// @vitest-environment jsdom
// What a live page does with the edits that a device made offline: the check before the
// provider, what is kept first, and what is asked. Real Yjs, a real editor, a real local database.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import type { Organization, User } from '@librediary/shared';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { useAuthStore } from '@/stores/auth';
import { copyOf, edit, trio } from '@/test/yjs-pages';

const calls = vi.hoisted(() => ({ order: [] as string[], storeFails: false }));
const service = vi.hoisted(() => ({ storeDeviceCopy: vi.fn() }));
vi.mock('@/services/pages.service', () => ({ pagesService: service }));
const snapshot = vi.hoisted(() => ({ snapshotBeforeReplacing: vi.fn() }));
vi.mock('@/services/live-snapshot', () => snapshot);
const server = vi.hoisted(() => ({ readServerState: vi.fn() }));
vi.mock('@/services/server-sync', () => server);
vi.mock('../useWorkspaceCipher', async (original) => ({
  ...(await (await import('@/test/cipher-mocks')).cipherMocks(original, () => ({ kind: 'plain' }))),
  workspaceCipher: vi.fn().mockResolvedValue(null),
}));

import { closeLocalDb } from '@/services/local-db';
import { openLocalDoc, hasLocalCopy } from '@/services/local-ydoc';
import { SessionExpiredError } from '../useCollaboration';
import {
  GAP_LIMIT_MS,
  readBase,
  readGap,
  readHeldOffline,
  writeBase,
  writeGap,
  writeHeldOffline,
  type OfflineTarget,
} from '@/services/offline-base';
import { useOfflineMerge, type OfflineMergeDeps } from '../useOfflineMerge';

let wrapper: VueWrapper;
let editor: Editor;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  editor = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!;
});
afterAll(() => wrapper.unmount());

const target: OfflineTarget = {
  userId: 'user-1',
  orgId: 'org-1',
  pageId: 'page-1',
  lineage: 'line-a',
  cipher: null,
};

function signIn() {
  const auth = useAuthStore();
  auth.user = { id: 'user-1' } as User;
  auth.organizations = [{ id: 'org-1', isEncrypted: false } as Organization];
  auth.currentOrganizationId = 'org-1';
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  setActivePinia(createPinia());
  signIn();
  calls.order = [];
  service.storeDeviceCopy.mockReset().mockImplementation(async () => {
    calls.order.push('server-copy');
    if (calls.storeFails) throw new Error('server down');
    return { stored: true };
  });
  snapshot.snapshotBeforeReplacing.mockReset().mockImplementation(async () => {
    calls.order.push('snapshot');
  });
  calls.storeFails = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeLocalDb();
  vi.unstubAllGlobals();
});

/** The page as the editor shows it: one paragraph for each text. */
function showPage(texts: string[]) {
  editor.commands.setContent(texts.map((text) => `<p>${text}</p>`).join(''));
}

const wordsOfEditor = () =>
  editor.state.doc.content.content.map((node: { textContent: string }) => node.textContent);

/** The local copy that the working document holds open: closing the document releases it. */
let openCopy: { destroy: () => Promise<void> } | null = null;

interface Setup {
  deps: OfflineMergeDeps;
  live: { doc: Y.Doc | null };
  page: { id: string; canEdit: boolean };
  merge: ReturnType<typeof useOfflineMerge>;
}

function setUp(over: Partial<OfflineMergeDeps> = {}): Setup {
  const live = { doc: new Y.Doc() as Y.Doc | null };
  const page = { id: 'page-1', canEdit: true };
  const deps: OfflineMergeDeps = {
    pageId: () => page.id,
    lineage: () => 'line-a',
    ydoc: () => live.doc,
    editor: () => editor,
    canEdit: () => page.canEdit,
    isConnected: () => false,
    isSynced: () => true,
    unsyncedChanges: () => 0,
    hold: vi.fn(),
    retry: vi.fn(),
    close: vi.fn(async () => {
      calls.order.push('close');
      live.doc = null;
      await openCopy?.destroy();
      openCopy = null;
    }),
    sessionExpired: vi.fn(),
    open: vi.fn(async () => {
      calls.order.push('open');
      live.doc = new Y.Doc();
    }),
    ...over,
  };
  return { deps, live, page, merge: useOfflineMerge(deps) };
}

/** A device copy on disk, and the page on a server that moved on. */
async function deviceWithClash() {
  const docs = trio(['one', 'two', 'three']);
  const persistence = await openLocalDoc(docs.device, { ...target });
  await writeBase(target, Y.encodeStateAsUpdate(docs.base), true);
  await writeGap(target, { since: Date.now() - GAP_LIMIT_MS - 5_000, edited: true });
  edit(docs.device, 1, 'two offline');
  edit(docs.server, 1, 'two by others');
  server.readServerState.mockImplementation(async () => ({
    doc: copyOf(docs.server),
    readOnly: false,
  }));
  openCopy = persistence;
  return docs;
}

describe('after a gap that needs the check', () => {
  it('keeps the device copy, on the device and on the server, before the page is opened from the server', async () => {
    const { device } = await deviceWithClash();
    const { merge, live, deps } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);

    const attached = await merge.gate({ doc: device, lineage: 'line-a' });

    expect(attached).toBe(false);
    // The order matters: nothing replaces the device copy before it is safe
    expect(calls.order).toEqual(['server-copy', 'close', 'open']);
    const held = await readHeldOffline(target);
    expect(held).not.toBeNull();
    const kept = new Y.Doc();
    Y.applyUpdate(kept, held!.device);
    expect((kept.getXmlFragment('default').get(1) as Y.XmlElement).toString()).toContain(
      'two offline'
    );
    expect(held!.base).not.toBeNull();
    // The old copy is gone, so that the page opens from the server
    expect(await hasLocalCopy({ ...target, encrypted: false })).toBe(false);
    expect(deps.open).toHaveBeenCalledOnce();
  });

  it('stores the copy on the server once when another window blocks the swap', async () => {
    const { device } = await deviceWithClash();
    // The copy stays open, as if another window held the page
    const { merge, live } = setUp({ close: vi.fn(async () => {}) });
    live.doc = device;
    showPage(['one', 'two', 'three']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(merge.waiting.value).toBe(true);
    const later = Date.now() + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    // The page opened again from the copy that stayed on the device
    live.doc = device;
    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(calls.order.filter((step) => step === 'server-copy')).toHaveLength(1);
    merge.reset();
  });

  it('replaces nothing when the server does not confirm the copy', async () => {
    const { device } = await deviceWithClash();
    calls.storeFails = true;
    const { merge, live, deps } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);

    expect(deps.close).not.toHaveBeenCalled();
    expect(deps.open).not.toHaveBeenCalled();
    expect(deps.retry).not.toHaveBeenCalled();
    expect(await hasLocalCopy({ ...target, encrypted: false })).toBe(true);
    // The copy is on the device, so that nothing is lost whatever happens next
    expect(await readHeldOffline(target)).not.toBeNull();
    expect(merge.waiting.value).toBe(true);
  });

  it('lets the provider start when the changes are in different places', async () => {
    const { device, base } = await deviceWithClash();
    // Others changed only another block (a block changed and changed back would mix in Yjs)
    const others = copyOf(base);
    edit(others, 2, 'three by others');
    server.readServerState.mockImplementation(async () => ({
      doc: copyOf(others),
      readOnly: false,
    }));
    const { merge, live, deps } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(true);
    expect(deps.sessionExpired).toHaveBeenLastCalledWith(false);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(await readHeldOffline(target)).toBeNull();
  });

  it('waits, and starts no provider, when the server cannot be read', async () => {
    const { device } = await deviceWithClash();
    server.readServerState.mockRejectedValue(new Error('offline'));
    const { merge, live } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(merge.waiting.value).toBe(true);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    merge.reset();
  });

  it('gives no answer to a page that was left while it checked', async () => {
    const { device } = await deviceWithClash();
    const { merge, live, page } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);
    server.readServerState.mockImplementation(async () => {
      page.id = 'page-2';
      return { doc: copyOf(device), readOnly: false };
    });

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(await readHeldOffline(target)).toBeNull();
  });

  it('holds a document of a locked workspace that holds something', async () => {
    const { workspaceCipher } = await import('../useWorkspaceCipher');
    const auth = useAuthStore();
    auth.organizations = [{ id: 'org-1', isEncrypted: true } as Organization];
    vi.mocked(workspaceCipher).mockResolvedValueOnce(null);
    const doc = trio(['one']).device;
    const { merge, live } = setUp();
    live.doc = doc;
    expect(await merge.gate({ doc, lineage: 'line-a' })).toBe(false);
    vi.mocked(workspaceCipher).mockResolvedValueOnce(null);
    const empty = new Y.Doc();
    live.doc = empty;
    expect(await merge.gate({ doc: empty, lineage: 'line-a' })).toBe(true);
  });
});

/** A held copy on disk, and the page as the server holds it, shown in the editor. */
async function heldClash(canEdit = true) {
  const docs = trio(['one', 'two', 'three']);
  edit(docs.device, 1, 'two offline');
  edit(docs.device, 2, 'three offline');
  edit(docs.server, 1, 'two by others');
  await writeHeldOffline(target, {
    device: Y.encodeStateAsUpdate(docs.device),
    base: Y.encodeStateAsUpdate(docs.base),
  });
  const setup = setUp();
  setup.live.doc = copyOf(docs.server);
  setup.page.canEdit = canEdit;
  showPage(['one', 'two by others', 'three']);
  return { ...docs, ...setup };
}

describe('a held offline copy, on a page that has synced', () => {
  it('asks about the places that clash only, with the clean changes in both', async () => {
    const { merge } = await heldClash();
    await merge.scan();

    expect(merge.prompts.value).toHaveLength(1);
    const [question] = merge.prompts.value;
    const words = (list: { json: string }[]) =>
      list.map((entry) => JSON.parse(entry.json).content[0].text);
    expect(words(question!.copy)).toEqual(['one', 'two offline', 'three offline']);
    expect(words(question!.pageNow!())).toEqual(['one', 'two by others', 'three offline']);
    expect(question!.pageLabel).toBe(i18n.global.t('offlineMerge.others'));
    expect(question!.copyLabel).toBe(i18n.global.t('offlineMerge.mine'));
    // Nothing changed yet
    expect(wordsOfEditor()).toEqual(['one', 'two by others', 'three']);
    expect(await readHeldOffline(target)).not.toBeNull();
  });

  it('puts the clean changes and the choices into the page as one edit, then lets the copy go', async () => {
    const { merge, live } = await heldClash();
    await merge.scan();
    const [question] = merge.prompts.value;
    const shown = question!.pageNow!();
    const originals = new Map<string, string>();
    for (const entry of [...question!.copy, ...shown]) originals.set(entry.key, entry.json);
    const mine = question!.copy.map((entry) => entry.key);
    calls.order = [];
    const steps = vi.fn();
    editor.on('transaction', steps);

    const answer = await question!.apply(
      mine,
      shown.map((entry) => entry.key),
      originals
    );

    editor.off('transaction', steps);
    expect(answer.done).toBe(true);
    expect(wordsOfEditor()).toEqual(['one', 'two offline', 'three offline']);
    // The server keeps the copy, and a version keeps the page, before the page changes
    expect(calls.order).toEqual(['server-copy', 'snapshot']);
    expect(steps).toHaveBeenCalledTimes(1);
    expect(await readHeldOffline(target)).toBeNull();
    expect(live.doc).not.toBeNull();
  });

  it('keeps the copy when a place changed while the member chose', async () => {
    const { merge } = await heldClash();
    await merge.scan();
    const [question] = merge.prompts.value;
    const shown = question!.pageNow!();
    const originals = new Map<string, string>();
    for (const entry of [...question!.copy, ...shown]) originals.set(entry.key, entry.json);
    // Someone else rewrote the clashing place meanwhile
    showPage(['one', 'two rewritten', 'three']);

    const answer = await question!.apply(
      question!.copy.map((entry) => entry.key),
      shown.map((entry) => entry.key),
      originals
    );

    expect(answer.done).toBe(false);
    expect(wordsOfEditor()[1]).toBe('two rewritten');
    expect(await readHeldOffline(target)).not.toBeNull();
  });

  it('keeps the copy of a page that was left before the member chose', async () => {
    const { merge, page } = await heldClash();
    await merge.scan();
    const [question] = merge.prompts.value;
    const shown = question!.pageNow!();
    const originals = new Map<string, string>();
    for (const entry of [...question!.copy, ...shown]) originals.set(entry.key, entry.json);
    // The member went to another page, which has a copy of its own
    const other = { ...target, pageId: 'page-2' };
    await writeHeldOffline(other, {
      device: Y.encodeStateAsUpdate(trio(['x']).device),
      base: null,
    });
    page.id = 'page-2';

    await expect(
      question!.apply(
        question!.copy.map((entry) => entry.key),
        shown.map((entry) => entry.key),
        originals
      )
    ).rejects.toThrow();

    expect(await readHeldOffline(target)).not.toBeNull();
    expect(await readHeldOffline(other)).not.toBeNull();
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
  });

  it('leaves the copy on the device when the server does not confirm it', async () => {
    const { merge } = await heldClash();
    await merge.scan();
    const [question] = merge.prompts.value;
    const shown = question!.pageNow!();
    const originals = new Map<string, string>();
    for (const entry of [...question!.copy, ...shown]) originals.set(entry.key, entry.json);
    calls.storeFails = true;

    await expect(
      question!.apply(
        question!.copy.map((entry) => entry.key),
        shown.map((entry) => entry.key),
        originals
      )
    ).rejects.toThrow('server down');

    expect(wordsOfEditor()).toEqual(['one', 'two by others', 'three']);
    expect(await readHeldOffline(target)).not.toBeNull();
  });

  it('adds changes that clash with nothing, with no question, and lets the copy go', async () => {
    const docs = trio(['one', 'two', 'three', 'four']);
    edit(docs.device, 0, 'one offline');
    edit(docs.server, 3, 'four by others');
    await writeHeldOffline(target, {
      device: Y.encodeStateAsUpdate(docs.device),
      base: Y.encodeStateAsUpdate(docs.base),
    });
    const { merge, live } = setUp();
    live.doc = copyOf(docs.server);
    showPage(['one', 'two', 'three', 'four by others']);

    await merge.scan();

    expect(merge.prompts.value).toEqual([]);
    expect(wordsOfEditor()).toEqual(['one offline', 'two', 'three', 'four by others']);
    expect(await readHeldOffline(target)).toBeNull();
  });

  it('lets the copy go, with no change, when the page holds it already', async () => {
    const docs = trio(['one', 'two']);
    edit(docs.device, 0, 'one offline');
    await writeHeldOffline(target, {
      device: Y.encodeStateAsUpdate(docs.device),
      base: Y.encodeStateAsUpdate(docs.base),
    });
    const { merge, live } = setUp();
    live.doc = copyOf(docs.device);
    showPage(['one offline', 'two']);

    await merge.scan();

    expect(merge.prompts.value).toEqual([]);
    expect(wordsOfEditor()).toEqual(['one offline', 'two']);
    expect(await readHeldOffline(target)).toBeNull();
  });

  it('keeps the copy of a member who can no longer edit, and offers it for download', async () => {
    const { merge } = await heldClash(false);
    await merge.scan();

    expect(merge.prompts.value).toEqual([]);
    expect(merge.viewOnly.value).toHaveLength(1);
    expect(await readHeldOffline(target)).not.toBeNull();
    await merge.viewOnly.value[0]!.remove();
    expect(await readHeldOffline(target)).toBeNull();
    expect(merge.viewOnly.value).toEqual([]);
  });

  it('does nothing for a page that has no held copy', async () => {
    const { merge, live } = setUp();
    live.doc = new Y.Doc();
    showPage(['one']);
    await merge.scan();
    expect(merge.prompts.value).toEqual([]);
    expect(merge.viewOnly.value).toEqual([]);
  });

  it('does nothing for a page that is not live', async () => {
    const { merge } = await heldClash();
    const quiet = setUp({ lineage: () => null });
    await quiet.merge.scan();
    expect(quiet.merge.prompts.value).toEqual([]);
    expect(merge.prompts.value).toEqual([]);
  });
});

describe('the base', () => {
  it('is kept once the page has synced with nothing waiting to be sent, and not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { merge, live, deps } = setUp({ unsyncedChanges: () => 2 });
      live.doc = trio(['one']).base;
      merge.maybeKeepBase();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await readBase(target)).toBeNull();

      Object.assign(deps, { unsyncedChanges: () => 0 });
      merge.maybeKeepBase();
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(async () => expect(await readBase(target)).not.toBeNull());
  });
});

describe('two members who are both online', () => {
  /** Two editors of one page, in sync, then both typing in the first paragraph at once. */
  async function typingTogether() {
    const docs = trio(['one', 'two']);
    // The device was in sync with the server, so its base is that state
    await writeBase(target, Y.encodeStateAsUpdate(docs.base), true);
    edit(docs.device, 0, 'one by me');
    edit(docs.server, 0, 'one by them');
    return docs;
  }

  it('never see the compare screen while they type in the same paragraph', async () => {
    const { device, server: other } = await typingTogether();
    const { merge, live } = setUp({ isConnected: () => true });
    live.doc = device;
    showPage(['one', 'two']);
    merge.connected();
    // The provider merges the typing of both as it arrives
    Y.applyUpdate(device, Y.encodeStateAsUpdate(other));
    Y.applyUpdate(other, Y.encodeStateAsUpdate(device));
    merge.synced();
    await merge.scan();

    expect(merge.prompts.value).toEqual([]);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(server.readServerState).not.toHaveBeenCalled();
    expect(await readHeldOffline(target)).toBeNull();
    merge.reset();
  });

  it('sync again with no question after a drop of the connection shorter than 30 seconds', async () => {
    const { device } = await typingTogether();
    const { merge, live } = setUp();
    live.doc = device;
    showPage(['one by me', 'two']);
    merge.disconnected();
    await vi.waitFor(async () => expect(await readGap(target)).not.toBeNull());

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(true);
    expect(server.readServerState).not.toHaveBeenCalled();
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    merge.reset();
  });

  it('sync again with no question after a reload, when the server has every change of the device', async () => {
    const { device, server: other } = await typingTogether();
    // The typing of this member reached the server, and the other member typed on in the same paragraph
    Y.applyUpdate(other, Y.encodeStateAsUpdate(device));
    edit(other, 0, 'one by them again');
    server.readServerState.mockImplementation(async () => ({
      doc: copyOf(other),
      readOnly: false,
    }));
    const { merge, live } = setUp();
    live.doc = device;
    showPage(['one by me', 'two']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(true);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(merge.prompts.value).toEqual([]);
    merge.reset();
  });
});

describe('the merge that Yjs makes, in a development build', () => {
  async function cleanMerge() {
    const docs = trio(['one', 'two', 'three', 'four']);
    await writeBase(target, Y.encodeStateAsUpdate(docs.base), true);
    await writeGap(target, { since: Date.now() - GAP_LIMIT_MS - 5_000, edited: true });
    edit(docs.device, 0, 'one offline');
    edit(docs.server, 3, 'four by others');
    server.readServerState.mockImplementation(async () => ({
      doc: copyOf(docs.server),
      readOnly: false,
    }));
    const setup = setUp();
    setup.live.doc = docs.device;
    showPage(['one', 'two', 'three', 'four']);
    expect(await setup.merge.gate({ doc: docs.device, lineage: 'line-a' })).toBe(true);
    return { ...docs, ...setup };
  }

  it('is checked against the merge by blocks, and a match reports nothing', async () => {
    expect(import.meta.env.DEV).toBe(true);
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { merge, device, server: other } = await cleanMerge();
    // The provider attaches: Yjs merges the server into the device
    Y.applyUpdate(device, Y.encodeStateAsUpdate(other));
    merge.synced();
    expect(report).not.toHaveBeenCalled();
    merge.reset();
  });

  it('reports a merge whose blocks differ from the merge by blocks', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { merge, device, server: other } = await cleanMerge();
    Y.applyUpdate(device, Y.encodeStateAsUpdate(other));
    // Something else than the expected merge came out
    edit(device, 0, 'not what diff3 made');
    merge.synced();
    expect(report).toHaveBeenCalledOnce();
    expect(String(report.mock.calls[0]![0])).toContain('differs from the merge by blocks');
    // The check is for one merge only: the next sync reports nothing
    merge.synced();
    expect(report).toHaveBeenCalledOnce();
    merge.reset();
  });
});

describe('a session that expired while the device was offline', () => {
  it('sends nothing until the member signs in, then checks before the first send', async () => {
    const { device } = await deviceWithClash();
    const docs = server.readServerState.getMockImplementation()!;
    server.readServerState.mockRejectedValue(new SessionExpiredError());
    const { merge, live, deps } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(merge.waiting.value).toBe(true);
    expect(deps.sessionExpired).toHaveBeenLastCalledWith(true);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(deps.close).not.toHaveBeenCalled();

    // Signed in again: the next ask reads the server, and the check finds the clash first
    server.readServerState.mockImplementation(docs);
    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(calls.order).toEqual(['server-copy', 'close', 'open']);
    expect(await readHeldOffline(target)).not.toBeNull();
    merge.reset();
  });
});

describe('a member who may only read now', () => {
  it('keeps the offline edits as a held copy, and opens the page from the server', async () => {
    const { device, server: other } = await deviceWithClash();
    edit(other, 1, 'two');
    server.readServerState.mockImplementation(async () => ({
      doc: copyOf(other),
      readOnly: true,
    }));
    const { merge, live, deps } = setUp();
    live.doc = device;
    showPage(['one', 'two', 'three']);

    expect(await merge.gate({ doc: device, lineage: 'line-a' })).toBe(false);
    expect(calls.order).toEqual(['server-copy', 'close', 'open']);
    expect(deps.open).toHaveBeenCalledOnce();
    const held = await readHeldOffline(target);
    const kept = new Y.Doc();
    Y.applyUpdate(kept, held!.device);
    expect((kept.getXmlFragment('default').get(1) as Y.XmlElement).toString()).toContain(
      'two offline'
    );
  });

  it('offers a copy for download that would merge or send with no question', async () => {
    const docs = trio(['one', 'two', 'three']);
    edit(docs.device, 0, 'one offline');
    await writeHeldOffline(target, {
      device: Y.encodeStateAsUpdate(docs.device),
      base: Y.encodeStateAsUpdate(docs.base),
    });
    const { merge, live, page } = setUp();
    page.canEdit = false;
    live.doc = copyOf(docs.server);
    showPage(['one', 'two', 'three']);

    await merge.scan();

    expect(merge.prompts.value).toEqual([]);
    expect(merge.viewOnly.value).toHaveLength(1);
    expect(wordsOfEditor()).toEqual(['one', 'two', 'three']);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(await readHeldOffline(target)).not.toBeNull();
  });
});
