// @vitest-environment jsdom
// The offline check of a page with content format 2: the readable pages are compared, and the
// sealed entries of the device leave only after the check says yes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import { generateKey, sealSyncEntry } from '@librediary/shared/crypto';
import { ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { FakeProvider, hub } from '@/test/fake-hub';

vi.mock('@hocuspocus/provider', async () => ({
  HocuspocusProvider: (await import('@/test/fake-hub')).FakeProvider,
}));
const service = vi.hoisted(() => ({ storeDeviceCopy: vi.fn() }));
vi.mock('@/services/pages.service', () => ({ pagesService: service }));
vi.mock('@/services/live-snapshot', () => ({ snapshotBeforeReplacing: vi.fn() }));
vi.stubEnv('VITE_API_URL', 'http://localhost:3000');

import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { useCollaboration } from '../useCollaboration';
import { useLocalPageCopy } from '../useLocalPageCopy';
import { useOfflineMerge } from '../useOfflineMerge';
import { useSealedSync } from '../useSealedSync';
import { workspaceCipher, workspaceEntryCipher } from '../useWorkspaceCipher';
import { EnvelopeSession } from '@/services/envelope-session';
import { closeLocalDb } from '@/services/local-db';
import {
  GAP_LIMIT_MS,
  readHeldOffline,
  writeBase,
  writeGap,
  writeHeldOffline,
  type OfflineTarget,
} from '@/services/offline-base';
import { useAuthStore } from '@/stores/auth';
import { ORG, USER, rotateKey, signIn, unlockWith } from '@/test/encrypted-workspace';
import { cipherOf, textOf } from '@/test/envelope-pages';
import { openEnvelopeState, sealEnvelopeState } from '@/services/e2ee-doc';
import { readLocalCopy } from '@/services/local-ydoc';
import { useEncryption } from '../useEncryption';
import { body, copyOf, edit, paragraph, trio } from '@/test/yjs-pages';

const NAME = `${ORG}/page-1/L1/e2ee2`;
const cleanUps: (() => unknown)[] = [];
let wrapper: VueWrapper;
let editor: Editor;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  editor = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!;
});
afterAll(() => wrapper.unmount());

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ success: true, data: { token: 't', expiresIn: 300_000 } }))
  );
  setActivePinia(createPinia());
  hub.reset();
  signIn({ [ORG]: { isEncrypted: true, hasFileKeys: true, contentFormat: 2 } });
  useAuthStore().entryMaxBytes = 100_000;
  await unlockWith();
  service.storeDeviceCopy.mockReset().mockResolvedValue({ stored: true });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const end of cleanUps.splice(0).reverse()) await end();
  hub.reset();
  vi.restoreAllMocks();
  await closeLocalDb();
  vi.unstubAllGlobals();
});

const targetNow = async (lineage = 'L1~e2ee2'): Promise<OfflineTarget> => ({
  userId: USER,
  orgId: ORG,
  pageId: 'page-1',
  lineage,
  cipher: (await workspaceCipher(ORG))!,
});

function openView() {
  let sealed!: ReturnType<typeof useSealedSync>;
  let collab!: ReturnType<typeof useCollaboration>;
  let merge!: ReturnType<typeof useOfflineMerge>;
  const view = mount(
    defineComponent({
      setup() {
        sealed = useSealedSync({ canWrite: () => true });
        merge = useOfflineMerge({
          pageId: () => 'page-1',
          lineage: () => 'L1',
          ydoc: () => collab.ydoc.value,
          editor: () => editor,
          canEdit: () => true,
          isConnected: () => collab.isConnected.value,
          isSynced: () => collab.isSynced.value,
          unsyncedChanges: () => sealed.session.value?.unsyncedCount ?? 1,
          session: () => sealed.session.value,
          hold: () => collab.holdProvider(),
          retry: () => collab.retryGate(),
          nameRefused: (reason) => collab.nameRefused(reason),
          close: () => collab.disconnect(),
          open: () => collab.connect(),
          sessionExpired: () => undefined,
        });
        collab = useCollaboration({
          documentName: () => `${ORG}/page-1`,
          syncLineage: () => 'L1',
          openLocal: useLocalPageCopy().openLocalCopy,
          sealed: sealed.sync,
          gate: (request) => merge.gate(request),
        });
        return () => h('div');
      },
    })
  );
  let gone = false;
  const close = async () => {
    if (gone) return;
    gone = true;
    merge.reset();
    const done = collab.disconnect();
    view.unmount();
    await done;
  };
  cleanUps.push(close);
  return { sealed, collab, merge, close };
}

async function otherMember() {
  const session = await EnvelopeSession.open({
    key: `other-${Math.random()}`,
    cipher: () => workspaceEntryCipher(ORG),
    maxEntryBytes: 100_000,
    readOnly: false,
    openLocal: async () => null,
    settings: { batchMs: 1, maxWaitMs: 1 },
  });
  const provider = new FakeProvider({
    name: NAME,
    document: session.envelope,
    onSynced: () => session.setProvider({ synced: true, unsynced: 0 }),
    onUnsyncedChanges: ({ number }) => session.setProvider({ synced: true, unsynced: number }),
  });
  cleanUps.push(() => session.close(() => provider.destroy()));
  await vi.waitFor(() => expect(session.synced).toBe(true));
  return session;
}

const count = () => hub.doc(NAME).getArray(ENVELOPE_ARRAY).length;

/** Three blocks on both sides; then the device edits one of them in a long gap, and reloads. */
async function afterOfflineEdit(mine: number, theirs: number | null) {
  const first = openView();
  await vi.waitFor(() => expect(first.collab.isSynced.value).toBe(true));
  const doc = first.collab.ydoc.value!;
  body(doc).insert(0, ['one', 'two', 'three'].map(paragraph));
  await vi.waitFor(() => expect(first.sealed.session.value!.unsyncedCount).toBe(0), 3000);
  const base = Y.encodeStateAsUpdate(doc);
  hub.goOffline();
  edit(doc, mine, 'by the device');
  await first.close();
  hub.online = true;
  await writeBase(await targetNow(), base, true);
  await writeGap(await targetNow(), { since: Date.now() - GAP_LIMIT_MS - 5000, edited: true });

  const other = await otherMember();
  if (theirs !== null) {
    const before = count();
    edit(other.inner, theirs, 'by the others');
    await vi.waitFor(() => expect(count()).toBe(before + 1));
  }
  return other;
}

describe('after the workspace changed its key', () => {
  const SECOND = `${NAME}.2`;
  /** The server has the page under the new name only. */
  async function convert(state: Uint8Array) {
    const next = await rotateKey();
    Y.applyUpdate(hub.doc(SECOND), await sealEnvelopeState(state, cipherOf(next, 2)));
    hub.refuseName = (name) => (name === SECOND ? null : 'update-or-reload');
  }

  it('offline edits of the old key stop no page: it opens, and they stay with a notice', async () => {
    const other = await afterOfflineEdit(0, null);
    await convert(Y.encodeStateAsUpdate(other.inner));
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true), 5000);
    expect(view.sealed.session.value!.keyEpoch).toBe(2);
    expect(textOf(view.collab.ydoc.value!)).toContain('two');
    await vi.waitFor(() => expect(view.sealed.notices.value.unusedCopy).toBe(true));
    const old = (await readLocalCopy(await targetNow()))!;
    const cipher = (await workspaceEntryCipher(ORG, 1))!;
    const { doc } = await openEnvelopeState(Y.encodeStateAsUpdate(old), cipher);
    expect(textOf(doc)).toContain('by the device');
  });

  it('a held offline copy of the old key is found, and the member is asked', async () => {
    const docs = trio(['one', 'two', 'three']);
    edit(docs.device, 1, 'by the device');
    edit(docs.server, 1, 'by the others');
    await writeHeldOffline(await targetNow(), {
      device: Y.encodeStateAsUpdate(docs.device),
      base: Y.encodeStateAsUpdate(docs.base),
    });
    await convert(Y.encodeStateAsUpdate(docs.server));
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true), 5000);
    editor.commands.setContent('<p>one</p><p>by the others</p><p>three</p>');
    await view.merge.scan();
    expect(view.merge.prompts.value).toHaveLength(1);
    const words = view.merge.prompts.value[0]!.copy.map((entry) => entry.json).join();
    expect(words).toContain('by the device');
  });
});

describe('offline edits of a page that syncs as sealed entries', () => {
  it('in different places merge with no question', async () => {
    const other = await afterOfflineEdit(0, 2);
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true));
    await vi.waitFor(() => expect(textOf(other.inner)).toContain('by the device'));
    expect(textOf(view.collab.ydoc.value!)).toContain('by the others');
    expect(await readHeldOffline(await targetNow())).toBeNull();
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
  });

  it('in the same place are kept and never sent, and the page opens from the server', async () => {
    const other = await afterOfflineEdit(1, 1);
    const before = count();
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true), 5000);

    expect(textOf(view.collab.ydoc.value!)).toContain('by the others');
    expect(textOf(view.collab.ydoc.value!)).not.toContain('by the device');
    const held = (await readHeldOffline(await targetNow()))!;
    const kept = new Y.Doc();
    Y.applyUpdate(kept, held.device);
    expect(textOf(kept)).toContain('by the device');
    expect(service.storeDeviceCopy).toHaveBeenCalledOnce();

    // The dropped entry is not on the server, now or after the next visit
    expect(count()).toBe(before);
    await view.close();
    const again = openView();
    await vi.waitFor(() => expect(again.collab.isSynced.value).toBe(true));
    expect(count()).toBe(before);
    expect(textOf(other.inner)).not.toContain('by the device');
  });

  it('are not sent while the server cannot be read', async () => {
    await afterOfflineEdit(0, null);
    const before = count();
    hub.goOffline();
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isLocalLoaded.value).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(view.collab.provider.value).toBeNull();
    expect(count()).toBe(before);
    expect(textOf(view.collab.ydoc.value!)).toContain('by the device');
  });

  it('are kept, and the member is asked, when a part of the server page does not open', async () => {
    await afterOfflineEdit(0, null);
    const junk = await sealSyncEntry(await generateKey(), ORG, 0, new Uint8Array([0, 0]));
    hub.doc(NAME).getArray<Uint8Array>(ENVELOPE_ARRAY).push([junk]);
    const before = count();
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true), 5000);
    expect(count()).toBe(before);
    expect(await readHeldOffline(await targetNow())).not.toBeNull();

    editor.commands.setContent('<p>one</p><p>two</p><p>three</p>');
    await view.merge.scan();
    expect(view.merge.prompts.value).toHaveLength(1);
    const words = view.merge.prompts.value[0]!.copy.map((entry) => entry.json).join();
    expect(words).toContain('by the device');
  });

  /** What a server does with copies: one for each content, and no more than the quota. */
  function quota(limit: number, during: () => unknown = () => undefined) {
    const copies = new Set<string>();
    service.storeDeviceCopy.mockImplementation(async (_org, _page, request) => {
      copies.add(JSON.stringify(request));
      if (copies.size > limit) throw new Error('TOO_MANY_DEVICE_COPIES');
      await during();
      return { stored: true };
    });
    return copies;
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const allText = async (view: ReturnType<typeof openView>) => {
    const kept = new Y.Doc();
    const held = await readHeldOffline(await targetNow());
    if (held) Y.applyUpdate(kept, held.device);
    return textOf(kept) + textOf(view.collab.ydoc.value!);
  };

  it('typed on and on while the copy is kept are not lost and do not use up the quota', async () => {
    await afterOfflineEdit(1, 1);
    let failures = 12;
    const copies = quota(20, async () => {
      await pause(30);
      // The answers of a bad network: the server has the copy, and the device does not know it
      if (failures-- > 0) throw new Error('no answer');
    });
    const view = openView();
    let typed = 0;
    // As an editor that the page makes read-only
    const typing = setInterval(() => {
      const doc = view.collab.ydoc.value;
      if (!doc || view.merge.keeping.value || body(doc).length < 3) return;
      edit(doc, 2, `word-${++typed}.`);
    }, 5);
    cleanUps.push(() => clearInterval(typing));
    for (let attempt = 0; attempt < 30; attempt++) {
      await pause(50);
      view.collab.retryGate();
    }
    expect(typed).toBeGreaterThan(30);
    expect(copies.size).toBeLessThan(5);

    clearInterval(typing);
    failures = 0;
    await vi.waitFor(
      () => {
        view.collab.retryGate();
        expect(view.collab.isSynced.value).toBe(true);
      },
      { interval: 50, timeout: 5000 }
    );
    expect(copies.size).toBeLessThan(6);
    expect(await allText(view)).toContain(`word-${typed}.`);
    expect(await allText(view)).toContain('by the device');
  });

  it('made by something else than the editor at each try do not use up the quota', async () => {
    await afterOfflineEdit(1, 1);
    const view = openView();
    let made = 0;
    const copies = quota(20, () => edit(view.collab.ydoc.value!, 2, `made-${++made}.`));
    for (let attempt = 0; attempt < 30; attempt++) {
      await pause(50);
      view.collab.retryGate();
    }
    expect(made).toBeGreaterThan(2);
    expect(copies.size).toBeLessThan(10);

    const last = made;
    const before = copies.size;
    service.storeDeviceCopy.mockResolvedValue({ stored: true });
    await vi.waitFor(
      () => {
        view.collab.retryGate();
        expect(view.collab.isSynced.value).toBe(true);
      },
      { interval: 50, timeout: 5000 }
    );
    expect(copies.size).toBe(before);
    expect(await allText(view)).toContain(`made-${last}.`);
    expect(await allText(view)).toContain('by the device');
  });

  it('can be made again after each end of the keeping', async () => {
    await afterOfflineEdit(1, 1);
    let fail!: (error: Error) => void;
    service.storeDeviceCopy.mockImplementation(
      () => new Promise((_resolve, reject) => (fail = reject))
    );
    const view = openView();
    await vi.waitFor(() => expect(service.storeDeviceCopy).toHaveBeenCalledTimes(1), 5000);
    expect(view.merge.keeping.value).toBe(true);
    fail(new Error('server down'));
    await vi.waitFor(() => expect(view.merge.keeping.value).toBe(false));

    view.collab.retryGate();
    await vi.waitFor(() => expect(service.storeDeviceCopy).toHaveBeenCalledTimes(2), 5000);
    const failFirst = fail;
    expect(view.merge.keeping.value).toBe(true);
    view.merge.reset();
    expect(view.merge.keeping.value).toBe(false);

    // The end of a run that was left says nothing about the one that runs now
    view.collab.retryGate();
    await vi.waitFor(() => expect(service.storeDeviceCopy).toHaveBeenCalledTimes(3), 5000);
    failFirst(new Error('late'));
    await pause(20);
    expect(view.merge.keeping.value).toBe(true);

    service.storeDeviceCopy.mockResolvedValue({ stored: true });
    fail(new Error('server down'));
    await vi.waitFor(() => expect(view.merge.keeping.value).toBe(false));
    view.collab.retryGate();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true), 5000);
    expect(view.merge.keeping.value).toBe(false);
  });

  it('that were kept before the change of format are still asked about', async () => {
    const docs = trio(['one', 'two', 'three']);
    edit(docs.device, 1, 'two offline');
    const view = openView();
    await vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true));
    const now = copyOf(docs.server);
    edit(now, 1, 'two by others');
    Y.applyUpdate(view.collab.ydoc.value!, Y.encodeStateAsUpdate(now));
    await vi.waitFor(() => expect(view.sealed.session.value!.unsyncedCount).toBe(0), 3000);
    await writeHeldOffline(await targetNow('L1'), {
      device: Y.encodeStateAsUpdate(docs.device),
      base: Y.encodeStateAsUpdate(docs.base),
    });
    editor.commands.setContent('<p>one</p><p>two by others</p><p>three</p>');
    await view.merge.scan();
    expect(view.merge.prompts.value).toHaveLength(1);
  });
});
