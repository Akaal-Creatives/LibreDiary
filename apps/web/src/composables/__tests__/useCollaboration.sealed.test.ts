// A page of a workspace with content format 2, from the composable down to the local database:
// real Yjs, real keys, real sealing. Only the server and its provider are in memory.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import * as Y from 'yjs';
import type { Organization } from '@librediary/shared';
import { generateKey, openSyncEntry, sealSyncEntry } from '@librediary/shared/crypto';
import { ENTRY_KIND_SNAPSHOT, ENVELOPE_ARRAY, readEntryKind } from '@librediary/shared/utils';
import { hub } from '@/test/fake-hub';

vi.mock('@hocuspocus/provider', async () => ({
  HocuspocusProvider: (await import('@/test/fake-hub')).FakeProvider,
}));
vi.stubGlobal(
  'fetch',
  vi.fn(async () => Response.json({ success: true, data: { token: 't', expiresIn: 300_000 } }))
);
vi.stubEnv('VITE_API_URL', 'http://localhost:3000');

import { useCollaboration } from '../useCollaboration';
import { useEncryption } from '../useEncryption';
import { useLocalPageCopy } from '../useLocalPageCopy';
import { useSealedSync } from '../useSealedSync';
import { workspaceCipher, workspaceEntryCipher } from '../useWorkspaceCipher';
import { useToast } from '../useToast';
import { closeLocalDb, openLocalDb } from '@/services/local-db';
import { hasLocalCopy, openLocalDoc, readLocalCopy } from '@/services/local-ydoc';
import { EnvelopeSession } from '@/services/envelope-session';
import { docSyncStates } from '@/services/doc-sync-state';
import { updateRequired } from '@/services/client-version';
import { useAuthStore } from '@/stores/auth';
import {
  ORG,
  USER,
  lockWorkspace,
  rotateKey,
  signIn,
  unlockWith,
} from '@/test/encrypted-workspace';
import { body, paragraph } from '@/test/yjs-pages';
import { cipherOf, holds, textOf, write } from '@/test/envelope-pages';
import { openEnvelopeState, sealEnvelopeState } from '@/services/e2ee-doc';
import { createWebLocks } from '@/test/web-locks';

const MARKER = 'ZEBRA-MARKER-7f3a';
const NAME = `${ORG}/page-1/L1/e2ee2`;
const LIMIT = 100_000;
const realNavigator = globalThis.navigator;
let key: Uint8Array;
const cleanUps: (() => unknown)[] = [];

function workspace(over: Partial<Organization> = {}) {
  signIn({ [ORG]: { isEncrypted: true, hasFileKeys: true, contentFormat: 2, ...over } });
  useAuthStore().entryMaxBytes = LIMIT;
}

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  setActivePinia(createPinia());
  hub.reset();
  docSyncStates.clear();
  const { toasts, removeToast } = useToast();
  [...toasts.value].forEach(({ id }) => removeToast(id));
  updateRequired.value = false;
  workspace();
  key = await unlockWith();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const end of cleanUps.splice(0)) await end();
  hub.reset();
  vi.restoreAllMocks();
  await closeLocalDb();
});

interface ViewOptions {
  canWrite?: Ref<boolean | null>;
  lineage?: Ref<string | null>;
  pageId?: Ref<string>;
  gate?: () => Promise<boolean>;
}

/** What a page view does: one collaboration with the encrypted sync. */
function openView({
  canWrite = ref<boolean | null>(true),
  lineage = ref<string | null>('L1'),
  pageId = ref('page-1'),
  gate,
}: ViewOptions = {}) {
  const on = {
    onSynced: vi.fn(),
    onServerReset: vi.fn(),
    onAuthenticationFailed: vi.fn(),
    onLocked: vi.fn(),
  };
  let sealed!: ReturnType<typeof useSealedSync>;
  let collab!: ReturnType<typeof useCollaboration>;
  const wrapper = mount(
    defineComponent({
      setup() {
        sealed = useSealedSync({ canWrite: () => canWrite.value, onLocked: on.onLocked });
        collab = useCollaboration({
          documentName: () => `${ORG}/${pageId.value}`,
          syncLineage: () => lineage.value,
          openLocal: useLocalPageCopy().openLocalCopy,
          sealed: sealed.sync,
          ...(gate && { gate }),
          ...on,
        });
        return () => h('div');
      },
    })
  );
  let gone = false;
  const close = async () => {
    if (gone) return;
    gone = true;
    const done = collab.disconnect();
    wrapper.unmount();
    await done;
  };
  cleanUps.push(close);
  return { sealed, collab, on, canWrite, lineage, pageId, close };
}

type View = ReturnType<typeof openView>;
const synced = (view: View) => vi.waitFor(() => expect(view.collab.isSynced.value).toBe(true));
const loaded = (view: View) => vi.waitFor(() => expect(view.collab.isLocalLoaded.value).toBe(true));
const saved = (view: View) =>
  vi.waitFor(() => expect(view.sealed.session.value?.unsyncedCount).toBe(0), { timeout: 3000 });
const inner = (view: View) => view.collab.ydoc.value!;
const serverArray = () => hub.doc(NAME).getArray<Uint8Array>(ENVELOPE_ARRAY);
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Another member, on another device that keeps nothing. */
async function otherMember(name = NAME) {
  const { FakeProvider } = await import('@/test/fake-hub');
  const session = await EnvelopeSession.open({
    key: `other-${Math.random()}`,
    cipher: () => workspaceEntryCipher(ORG),
    maxEntryBytes: LIMIT,
    readOnly: false,
    openLocal: async () => null,
    settings: { batchMs: 1, maxWaitMs: 1 },
  });
  const provider = new FakeProvider({
    name,
    document: session.envelope,
    onSynced: () => session.setProvider({ synced: true, unsynced: 0 }),
    onUnsyncedChanges: ({ number }) => session.setProvider({ synced: true, unsynced: number }),
  });
  cleanUps.push(() => session.close(() => provider.destroy()));
  await vi.waitFor(() => expect(session.synced).toBe(true));
  return session;
}

const utf16 = (text: string) => Buffer.from(text, 'utf16le');
function expectNowhere(bytes: Uint8Array[], text: string) {
  for (const part of bytes) {
    expect(holds(part, text)).toBe(false);
    expect(Buffer.from(part).includes(utf16(text))).toBe(false);
  }
}

/** All bytes that the local database of the member holds. */
async function onDevice(): Promise<Uint8Array[]> {
  const db = await openLocalDb(USER);
  const values = [...(await db.getAll('encryptedDocs')), ...(await db.getAll('meta'))];
  return values.map((value) =>
    value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value))
  );
}

describe('a page that syncs as sealed entries', () => {
  it('reaches the other member, and only ciphertext leaves the page', async () => {
    const view = openView();
    await synced(view);
    expect(hub.providers[0]!.options.name).toBe(NAME);
    const other = await otherMember();

    write(inner(view), MARKER);
    inner(view).getMap('canvas-elements').set('e1', { id: 'e1', text: MARKER });
    inner(view)
      .getMap('annotations')
      .set('a|1', JSON.stringify({ note: MARKER }));
    await vi.waitFor(() => expect(textOf(other.inner)).toContain(MARKER));
    expect(other.inner.getMap('canvas-elements').get('e1')).toEqual({ id: 'e1', text: MARKER });
    expect(other.inner.getMap('annotations').size).toBe(1);

    write(other.inner, 'an answer');
    await vi.waitFor(() => expect(textOf(inner(view))).toContain('an answer'));

    await view.close();
    expect(hub.sent.length).toBeGreaterThan(0);
    expectNowhere([...hub.sent, Y.encodeStateAsUpdate(hub.doc(NAME))], MARKER);
    const device = await onDevice();
    expect(device.some((part) => part.length > 100)).toBe(true);
    expectNowhere(device, MARKER);
  });

  it('control: format 1 sends the text, under the old name', async () => {
    workspace({ contentFormat: 1 });
    const view = openView();
    await synced(view);
    write(inner(view), MARKER);
    expect(hub.providers[0]!.options.name).toBe(`${ORG}/page-1/L1`);
    expect(hub.sent.some((part) => holds(part, MARKER))).toBe(true);
  });

  it('is synced only when each received entry is in the page', async () => {
    const other = await otherMember();
    write(other.inner, 'from before');
    await vi.waitFor(() => expect(serverArray().length).toBe(1));
    const view = openView();
    const texts: string[] = [];
    view.on.onSynced.mockImplementation(() => texts.push(textOf(inner(view))));
    await synced(view);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('from before');
    // Once for each connection, not after each batch of entries
    write(other.inner, 'later');
    await vi.waitFor(() => expect(textOf(inner(view))).toContain('later'));
    expect(texts).toHaveLength(1);
  });

  it('counts an edit as not synced from the keystroke on', async () => {
    const view = openView();
    await synced(view);
    await saved(view);
    expect(docSyncStates.get(`${ORG}/page-1`)?.unsynced).toBe(false);
    write(inner(view), 'typed');
    expect(serverArray().length).toBe(0);
    expect(docSyncStates.get(`${ORG}/page-1`)?.unsynced).toBe(true);
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    await saved(view);
    expect(docSyncStates.get(`${ORG}/page-1`)?.unsynced).toBe(false);
    const later = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });

  it('shows the own caret as the own one', async () => {
    const view = openView();
    await synced(view);
    expect(inner(view).clientID).toBe(hub.providers[0]!.awareness.clientID);
  });

  it('keeps the last edit when the member leaves at once, and the next visit has it', async () => {
    const pageId = ref('page-1');
    const view = openView({ pageId });
    await synced(view);
    write(inner(view), 'typed just before');
    pageId.value = 'page-2';
    await nextTick();
    pageId.value = 'page-1';
    await synced(view);
    expect(textOf(inner(view))).toContain('typed just before');
    expect(serverArray().length).toBe(1);
  });
});

describe('offline', () => {
  it('both sides edit, the device reloads, and nothing is lost or doubled', async () => {
    const first = openView();
    await synced(first);
    write(inner(first), 'start');
    await saved(first);
    const other = await otherMember();
    hub.open()[0]!.drop();
    write(inner(first), 'written offline');
    await first.close();
    write(other.inner, 'written online');
    await vi.waitFor(() => expect(serverArray().length).toBe(2));

    // The gate holds the entries back until it says yes
    let allow = false;
    const view = openView({ gate: async () => allow });
    await loaded(view);
    expect(textOf(inner(view))).toContain('written offline');
    await settle();
    expect(serverArray().length).toBe(2);

    allow = true;
    view.collab.retryGate();
    await synced(view);
    await vi.waitFor(() => expect(textOf(other.inner)).toContain('written offline'));
    for (const text of ['start', 'written offline', 'written online']) {
      expect(textOf(inner(view)).split(text)).toHaveLength(2);
    }
    expect(textOf(other.inner)).toBe(textOf(inner(view)));
  });
});

describe('a workspace that may not open', () => {
  it('without a key has no document, no provider and no copy', async () => {
    lockWorkspace();
    const view = openView();
    await vi.waitFor(() => expect(view.sealed.locked.value).toBe(true));
    await settle();
    expect(view.collab.ydoc.value).toBeNull();
    expect(view.collab.isLocalLoaded.value).toBe(false);
    expect(hub.providers).toHaveLength(0);
  });

  it('without the limit of the server has no provider', async () => {
    useAuthStore().entryMaxBytes = null;
    const view = openView();
    await vi.waitFor(() => expect(view.sealed.notices.value.saveProblem).toBe('refused'));
    expect(hub.providers).toHaveLength(0);
    expect(view.collab.ydoc.value).toBeNull();
  });

  it('of an unknown format opens nothing and asks for an update', async () => {
    workspace({ contentFormat: 3 });
    const view = openView();
    await settle();
    expect(updateRequired.value).toBe(true);
    expect(hub.providers).toHaveLength(0);
    expect(view.collab.ydoc.value).toBeNull();
  });

  it('that changes its format while the page is open gets the new kind of document', async () => {
    workspace({ contentFormat: 1 });
    const view = openView();
    await synced(view);
    workspace({ contentFormat: 2 });
    await vi.waitFor(() => expect(hub.open().map((p) => p.options.name)).toEqual([NAME]));
  });

  it('that is not known yet opens nothing, and then the right kind of document', async () => {
    const doc = new Y.Doc();
    const cipher = (await workspaceCipher(ORG))!;
    const copy = { userId: USER, orgId: ORG, pageId: 'page-1', lineage: 'L1', cipher };
    const made = await openLocalDoc(doc, copy);
    body(doc).insert(0, [paragraph(MARKER)]);
    await made.destroy();

    const known = useAuthStore().organizations;
    useAuthStore().organizations = [];
    const view = openView();
    await settle();
    expect(view.collab.ydoc.value).toBeNull();
    expect(hub.providers).toHaveLength(0);

    useAuthStore().organizations = known;
    await synced(view);
    expect(hub.providers.map((provider) => provider.options.name)).toEqual([NAME]);
    expectNowhere(hub.sent, MARKER);
  });

  it('that is not known any more starts no sync of a readable document', async () => {
    workspace({ contentFormat: 1 });
    const lineage = ref<string | null>('L1');
    const view = openView({ gate: async () => true, lineage });
    await synced(view);
    const known = useAuthStore().organizations;
    useAuthStore().organizations = [];
    view.collab.holdProvider();
    view.collab.retryGate();
    await settle();
    expect(hub.open()).toHaveLength(0);
    useAuthStore().organizations = known;
    await vi.waitFor(() => expect(hub.open()).toHaveLength(1));
  });

  it('keeps the page open while the session is renewed', async () => {
    const view = openView();
    await synced(view);
    const doc = inner(view);
    useAuthStore().organizations = [];
    await nextTick();
    expect(view.collab.ydoc.value).toBe(doc);
  });
});

describe('a lock', () => {
  it('that is forced stops everything before the keys are zeroed', async () => {
    const view = openView();
    await synced(view);
    await saved(view);
    const session = view.sealed.session.value!;
    write(inner(view), 'not sealed yet');
    const sentBefore = hub.sent.length;
    const keyAtStop: boolean[] = [];
    view.on.onLocked.mockImplementation(() =>
      // The key of the workspace still works here: the stop comes first
      keyAtStop.push(useEncryption().isUnlocked.value && key.some((byte) => byte !== 0))
    );
    const put = vi.spyOn(await openLocalDb(USER), 'put');

    useEncryption().clearKeys();

    // All of it is done when clearKeys() returns
    expect(keyAtStop).toEqual([true]);
    expect(view.collab.ydoc.value).toBeNull();
    expect(view.collab.provider.value).toBeNull();
    expect(view.collab.isLocalLoaded.value).toBe(false);
    expect(hub.open()).toHaveLength(0);
    expect(session.inner.isDestroyed).toBe(true);
    expect(view.sealed.locked.value).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(hub.sent).toHaveLength(sentBefore);
    expect(put).not.toHaveBeenCalled();
    // The edit could not be kept, and that is said
    expect(useToast().toasts.value.some(({ type }) => type === 'warning')).toBe(true);
  });

  it('that the member asks for sends the last edit first', async () => {
    const view = openView();
    await synced(view);
    write(inner(view), 'the last edit');
    const warnings = useToast().toasts.value.length;
    const locking = useEncryption().lock();
    expect(view.sealed.finishing.value).toBe(true);
    await locking;
    expect(serverArray().length).toBe(1);
    expect(view.collab.ydoc.value).toBeNull();
    expect(useToast().toasts.value).toHaveLength(warnings);
  });

  it('goes on when the server does not answer', async () => {
    const view = openView();
    await synced(view);
    hub.goOffline();
    write(inner(view), 'offline');
    const before = Date.now();
    await useEncryption().lock();
    expect(Date.now() - before).toBeLessThan(5000);
    expect(useEncryption().isUnlocked.value).toBe(false);
    expect(useToast().toasts.value.some(({ type }) => type === 'warning')).toBe(true);
  });

  const expectLocked = (view: View) => {
    expect(hub.providers).toHaveLength(0);
    expect(view.collab.ydoc.value).toBeNull();
    expect(view.sealed.session.value).toBeNull();
    expect(view.sealed.locked.value).toBe(true);
  };

  it('while the page opens leaves nothing open', async () => {
    // The key is in memory already, as for each page after the first one
    await workspaceEntryCipher(ORG);
    const view = openView();
    useEncryption().clearKeys();
    await settle();
    expectLocked(view);
  });

  it('at any step of the opening leaves nothing open', async () => {
    for (let steps = 1; steps <= 40; steps++) {
      await unlockWith();
      await workspaceEntryCipher(ORG);
      const view = openView();
      for (let step = 0; step < steps; step++) await Promise.resolve();
      useEncryption().clearKeys();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expectLocked(view);
      await view.close();
    }
  });

  it('at any step of a seal never gives zeroes to the encryption', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const isZero = (data: unknown) =>
      data instanceof ArrayBuffer && new Uint8Array(data).every((byte) => byte === 0);
    for (let steps = 0; steps <= 20; steps++) {
      await unlockWith();
      const entries = (await workspaceEntryCipher(ORG))!;
      const copies = (await workspaceCipher(ORG))!;
      const seals = Promise.allSettled([
        entries.seal(0, new Uint8Array([1])),
        copies.encrypt(new Uint8Array([1])),
      ]);
      for (let step = 0; step < steps; step++) await Promise.resolve();
      useEncryption().clearKeys();
      await seals;
    }
    expect(importKey).toHaveBeenCalled();
    expect(importKey.mock.calls.filter(([, data]) => isZero(data))).toEqual([]);
  });

  it('while the copy of this device is read leaves nothing open', async () => {
    const before = openView();
    await synced(before);
    write(inner(before), 'on this device');
    await saved(before);
    await before.close();
    hub.providers.length = 0;
    const { locks } = createWebLocks();
    const cleared = vi.fn(() => useEncryption().clearKeys());
    vi.stubGlobal('navigator', {
      onLine: true,
      locks: {
        request: (...args: Parameters<typeof locks.request>) => {
          cleared();
          return locks.request(...args);
        },
      },
    });
    try {
      const view = openView();
      await vi.waitFor(() => expect(cleared).toHaveBeenCalledOnce());
      await settle();
      expectLocked(view);
    } finally {
      vi.stubGlobal('navigator', realNavigator);
    }
  });
});

const isWarned = () => useToast().toasts.value.some(({ type }) => type === 'warning');
const shownUnsynced = () => docSyncStates.get(`${ORG}/page-1`)?.unsynced ?? false;

describe('a page that is opened offline', () => {
  /** A page that is in sync, on this device and on the server. */
  async function syncedPage() {
    const view = openView();
    await synced(view);
    write(inner(view), 'hello');
    await saved(view);
    await view.close();
    hub.goOffline();
  }

  it.each([
    ['a member who can edit', true],
    ['a viewer', false],
  ])('and not edited is not "unsynced", and a lock warns of nothing: %s', async (_who, may) => {
    await syncedPage();
    const view = openView({ canWrite: ref(may) });
    await loaded(view);
    await settle();
    expect(textOf(inner(view))).toContain('hello');
    expect(view.sealed.session.value!.unsyncedCount).toBe(0);
    expect(shownUnsynced()).toBe(false);
    await useEncryption().lock();
    expect(useToast().toasts.value).toEqual([]);
  });

  it('with an edit of an earlier visit is "unsynced", and a lock warns of it', async () => {
    await syncedPage();
    const earlier = openView();
    await loaded(earlier);
    write(inner(earlier), 'never sent');
    await earlier.close();
    const view = openView();
    await loaded(view);
    await settle();
    expect(textOf(inner(view))).toContain('never sent');
    expect(view.sealed.session.value!.unsyncedCount).toBeGreaterThan(0);
    expect(shownUnsynced()).toBe(true);
    await useEncryption().lock();
    expect(isWarned()).toBe(true);
  });

  it('is in sync again, also for the next visit, when the server took the edit', async () => {
    await syncedPage();
    const earlier = openView();
    await loaded(earlier);
    write(inner(earlier), 'sent later');
    await earlier.close();
    hub.online = true;
    const online = openView();
    await synced(online);
    await saved(online);
    await online.close();
    hub.goOffline();
    const view = openView();
    await loaded(view);
    await settle();
    expect(textOf(inner(view))).toContain('sent later');
    expect(view.sealed.session.value!.unsyncedCount).toBe(0);
    expect(shownUnsynced()).toBe(false);
  });

  const leave = () => {
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    return leaving.defaultPrevented;
  };
  const sealedEntries = (view: View) =>
    view.sealed.session.value!.envelope.getArray(ENVELOPE_ARRAY).length;
  const copyOnDevice = async () => {
    const cipher = (await workspaceCipher(ORG))!;
    const copy = await readLocalCopy({
      userId: USER,
      orgId: ORG,
      pageId: 'page-1',
      lineage: 'L1~e2ee2',
      cipher,
    });
    return copy?.getArray(ENVELOPE_ARRAY).length ?? 0;
  };

  it('asks before a reload while a sealed edit is not in the copy of the device', async () => {
    await syncedPage();
    const view = openView();
    await loaded(view);
    expect(leave()).toBe(false);
    write(inner(view), 'sealed, not saved');
    await vi.waitFor(() => expect(sealedEntries(view)).toBe(2), { interval: 5, timeout: 3000 });
    expect(await copyOnDevice()).toBe(1);
    expect(leave()).toBe(true);
    await vi.waitFor(async () => expect(await copyOnDevice()).toBe(2), 3000);
    await vi.waitFor(() => expect(leave()).toBe(false));
  });

  it('saves the last edit at once when the page is hidden', async () => {
    await syncedPage();
    const view = openView();
    await loaded(view);
    write(inner(view), 'typed, then another app');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    // Both waits, for the seal and for the save, would take 800 ms
    await vi.waitFor(async () => expect(await copyOnDevice()).toBe(2), 300);
  });
});

describe('a refusal of the server', () => {
  it.each([
    ['plain-content-refused', 'refused'],
    ['entry-too-large', 'too-large'],
  ] as const)('%s ends the sync, and the edit stays in the page', async (reason, problem) => {
    const view = openView();
    await synced(view);
    hub.refuse = () => reason;
    write(inner(view), 'refused text');
    await vi.waitFor(() => expect(view.sealed.notices.value.saveProblem).toBe(problem));
    expect(view.collab.provider.value).toBeNull();
    expect(textOf(inner(view))).toContain('refused text');
    expect(docSyncStates.get(`${ORG}/page-1`)?.unsynced).toBe(true);
    // No loop, also when the page is read again
    view.lineage.value = null;
    await nextTick();
    view.lineage.value = 'L1';
    await settle();
    expect(hub.providers).toHaveLength(1);
  });

  it('document-full makes the page smaller once, and goes on', async () => {
    const view = openView();
    await synced(view);
    write(inner(view), 'one');
    await saved(view);
    hub.refuse = (update) => {
      const kinds: number[] = [];
      for (const item of Y.decodeUpdate(update).structs) {
        if (item instanceof Y.Item && item.content instanceof Y.ContentBinary) {
          kinds.push(readEntryKind(item.content.content));
        }
      }
      return kinds.length > 0 && !kinds.includes(ENTRY_KIND_SNAPSHOT) ? 'document-full' : null;
    };
    write(inner(view), 'two');
    await vi.waitFor(() => expect(hub.providers).toHaveLength(2));
    await synced(view);
    expect(serverArray().length).toBe(1);
    expect(view.sealed.notices.value.saveProblem).toBeNull();
  });

  it('document-full for the second time is told to the member', async () => {
    const view = openView();
    await synced(view);
    write(inner(view), 'one');
    await saved(view);
    hub.refuse = () => 'document-full';
    write(inner(view), 'two');
    await vi.waitFor(() => expect(view.sealed.notices.value.saveProblem).toBe('page-full'));
    await settle();
    expect(hub.providers).toHaveLength(2);
  });

  it('update-or-reload uses the path of the gate, for both formats', async () => {
    for (const contentFormat of [2, 1]) {
      workspace({ contentFormat });
      const view = openView();
      await synced(view);
      hub.open()[0]!.closeWith('update-or-reload');
      await vi.waitFor(() =>
        expect(view.on.onAuthenticationFailed).toHaveBeenCalledExactlyOnceWith('update-or-reload')
      );
      expect(view.collab.provider.value).toBeNull();
      await view.close();
    }
  });

  it('access-denied reads the page again', async () => {
    const view = openView();
    await synced(view);
    hub.open()[0]!.closeWith('access-denied');
    expect(view.on.onServerReset).toHaveBeenCalledOnce();
    expect(view.collab.provider.value).toBeNull();
  });

  it('an edit above the limit is not sent, and the warning stays', async () => {
    useAuthStore().entryMaxBytes = 2000;
    const view = openView();
    await synced(view);
    write(inner(view), 'x'.repeat(5000));
    await vi.waitFor(() => expect(view.sealed.notices.value.saveProblem).toBe('too-large'));
    expect(serverArray().length).toBe(0);
    expect(docSyncStates.get(`${ORG}/page-1`)?.unsynced).toBe(true);
  });
});

describe('a viewer', () => {
  it('writes no entry, also not for what Yjs cleans up, and is not "unsynced"', async () => {
    const [one, two] = [await otherMember(), await otherMember()];
    write(one.inner, 'some words');
    const words = (doc: Y.Doc) => (body(doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    await vi.waitFor(() => expect(textOf(two.inner)).toContain('some words'));
    hub.readOnly = true;
    const view = openView({ canWrite: ref(false) });
    await synced(view);
    expect(words(inner(view)).length).toBe(10);
    hub.readOnly = false;
    const cleaned = vi.fn();
    inner(view).on('update', (_update: Uint8Array, origin: unknown) => {
      if (origin === null) cleaned();
    });
    // Two members make the same words bold at once: one pair of the marks has no use
    words(one.inner).format(0, 4, { bold: true });
    words(two.inner).format(0, 4, { bold: true });
    await vi.waitFor(() => expect(cleaned).toHaveBeenCalled());
    hub.readOnly = true;
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const entries = view.sealed.session.value!.envelope.getArray(ENVELOPE_ARRAY).length;
    expect(entries).toBe(serverArray().length);
    expect(view.sealed.session.value!.unsyncedCount).toBe(0);
    expect(docSyncStates.get(`${ORG}/page-1`)?.unsynced).toBe(false);
  });

  it('with entries that the server lacks sends nothing, and the page says so', async () => {
    const editing = openView();
    await synced(editing);
    hub.goOffline();
    write(inner(editing), 'from when I could edit');
    await editing.close();
    hub.online = true;
    hub.readOnly = true;
    const view = openView({ canWrite: ref(false) });
    await synced(view);
    await settle();
    expect(serverArray().length).toBe(0);
    expect(textOf(inner(view))).toContain('from when I could edit');
    expect(view.sealed.session.value!.unsyncedCount).toBeGreaterThan(0);
    expect(shownUnsynced()).toBe(true);
    await useEncryption().lock();
    expect(isWarned()).toBe(true);
  });

  it('who gets the right to edit sends what the next edit builds on', async () => {
    const view = openView({ canWrite: ref(false) });
    await synced(view);
    inner(view).getMap('annotations').set('held', 1);
    view.canWrite.value = true;
    await nextTick();
    write(inner(view), 'the first edit');
    await saved(view);
    const other = await otherMember();
    expect(textOf(other.inner)).toContain('the first edit');
    expect(other.complete).toBe(true);
  });
});

describe('the workspace changes its key while the page is open', () => {
  const SECOND = `${NAME}.2`;
  /** As the server does it: a new key, the content again under the new name, the old one closed. */
  async function convert({ hasShare = true } = {}) {
    const next = await rotateKey({ hasShare });
    const body = new Y.Doc();
    Y.applyUpdate(
      body,
      hub.docs.has('converted')
        ? Y.encodeStateAsUpdate(hub.doc('converted'))
        : new Uint8Array([0, 0])
    );
    const state = await sealEnvelopeState(Y.encodeStateAsUpdate(body), cipherOf(next, 2));
    Y.applyUpdate(hub.doc(SECOND), state);
    hub.refuseName = (name) => (name === SECOND ? null : 'update-or-reload');
    return next;
  }
  const entriesOf = (name: string) => hub.doc(name).getArray<Uint8Array>(ENVELOPE_ARRAY).toArray();
  /** Each entry of a document opens with the key of its name, and with no other. */
  async function expectOnly(name: string, own: Uint8Array, other: Uint8Array) {
    for (const entry of entriesOf(name)) {
      await expect(openSyncEntry(own, ORG, entry)).resolves.toBeDefined();
      await expect(openSyncEntry(other, ORG, entry)).rejects.toThrow();
    }
  }
  /** A page with a text that is on the server, and what the server converts it from. */
  async function openWith(text: string) {
    const view = openView();
    await synced(view);
    write(inner(view), text);
    await saved(view);
    Y.applyUpdate(hub.doc('converted'), Y.encodeStateAsUpdate(inner(view)));
    return view;
  }
  const names = () => hub.providers.map((provider) => provider.options.name);

  it('opens the page again under the new name, and the name and the entries always agree', async () => {
    const view = await openWith('before');
    const next = await convert();
    hub.open()[0]!.closeWith('update-or-reload');
    await vi.waitFor(() => expect(names()).toEqual([NAME, SECOND]));
    await synced(view);
    expect(view.sealed.session.value!.keyEpoch).toBe(2);
    expect(textOf(inner(view))).toContain('before');
    write(inner(view), 'after');
    await saved(view);
    await expectOnly(NAME, key, next);
    await expectOnly(SECOND, next, key);
    expect(entriesOf(SECOND).length).toBeGreaterThan(1);
    expect(view.on.onAuthenticationFailed).toHaveBeenCalledExactlyOnceWith('update-or-reload');
  });

  it('goes on under the old name with the old key until the server refuses it', async () => {
    const view = await openWith('before');
    const next = await rotateKey();
    // Another part of the app already has the new key
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    write(inner(view), 'still the old key');
    await saved(view);
    expect(names()).toEqual([NAME]);
    await expectOnly(NAME, key, next);
  });

  it('keeps an edit that was not sent in the copy of the old key, and tells the member', async () => {
    const view = await openWith('before');
    hub.goOffline();
    write(inner(view), MARKER);
    await vi.waitFor(() => expect(view.sealed.session.value?.unsyncedCount).toBeGreaterThan(0));
    const next = await convert();
    hub.goOnline();
    await vi.waitFor(() => expect(names()).toContain(SECOND));
    await synced(view);
    await vi.waitFor(() => expect(view.sealed.notices.value.unusedCopy).toBe(true));
    await expectOnly(SECOND, next, key);
    const cipher = (await workspaceCipher(ORG))!;
    const at = { userId: USER, orgId: ORG, pageId: 'page-1', lineage: 'L1~e2ee2', cipher };
    const old = (await readLocalCopy(at))!;
    const { doc } = await openEnvelopeState(Y.encodeStateAsUpdate(old), cipherOf(key));
    expect(textOf(doc)).toContain(MARKER);
  });

  it('removes the copy of the old key when the page has all of it', async () => {
    const view = await openWith('before');
    await convert();
    hub.open()[0]!.closeWith('update-or-reload');
    await vi.waitFor(() => expect(names()).toContain(SECOND));
    await synced(view);
    const old = {
      userId: USER,
      orgId: ORG,
      pageId: 'page-1',
      lineage: 'L1~e2ee2',
      encrypted: true,
    };
    await vi.waitFor(async () => expect(await hasLocalCopy(old)).toBe(false));
    expect(view.sealed.notices.value.unusedCopy).toBe(false);
  });

  it('shows the page as locked when this member has no share of the new key', async () => {
    const view = await openWith('before');
    await convert({ hasShare: false });
    hub.open()[0]!.closeWith('update-or-reload');
    await vi.waitFor(() => expect(view.sealed.locked.value).toBe(true));
    await settle();
    expect(names()).toEqual([NAME]);
    expect(view.sealed.session.value).toBeNull();
  });

  it('does not open the page again when the key is the same, or cannot be read', async () => {
    const view = await openWith('before');
    hub.open()[0]!.closeWith('update-or-reload');
    await vi.waitFor(() => expect(view.on.onAuthenticationFailed).toHaveBeenCalledOnce());
    await settle();
    expect(names()).toEqual([NAME]);
    expect(textOf(inner(view))).toContain('before');
  });
});

describe('the copy on this device', () => {
  const target = async (lineage: string) => ({
    userId: USER,
    orgId: ORG,
    pageId: 'page-1',
    lineage,
    cipher: (await workspaceCipher(ORG))!,
  });

  async function storeCopy(lineage: string, doc = new Y.Doc()) {
    const made = await openLocalDoc(doc, await target(lineage));
    body(doc).insert(0, [paragraph(MARKER)]);
    await made.destroy();
  }

  it.each(['L1', 'L1~e2ee2'])(
    'that is a readable page (%s) is not sent, not changed, and reported',
    async (lineage) => {
      await storeCopy(lineage);
      const view = openView();
      await synced(view);
      write(inner(view), 'new text');
      await saved(view);
      await vi.waitFor(() => expect(view.sealed.notices.value.unusedCopy).toBe(true));
      await view.close();

      expect(textOf(inner2())).not.toContain(MARKER);
      expectNowhere(hub.sent, MARKER);
      const copy = (await readLocalCopy(await target(lineage)))!;
      expect(textOf(copy)).toContain(MARKER);
      expect(textOf(copy)).not.toContain('new text');
    }
  );
  const inner2 = () => hub.doc(NAME);

  it('that hides readable content in the entry array is refused too', async () => {
    const doc = new Y.Doc();
    const made = await openLocalDoc(doc, await target('L1~e2ee2'));
    doc.getArray<unknown>(ENVELOPE_ARRAY).push([MARKER]);
    await made.destroy();
    const view = openView();
    await synced(view);
    expect(view.sealed.notices.value.unusedCopy).toBe(true);
    expectNowhere(hub.sent, MARKER);
  });

  it('from before the change of format says nothing when the page has all of it', async () => {
    const view = openView();
    await synced(view);
    write(inner(view), 'shared');
    await saved(view);
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(inner(view)));
    const made = await openLocalDoc(new Y.Doc(), await target('L1'));
    await made.destroy();
    const db = await openLocalDb(USER);
    const cipher = (await workspaceCipher(ORG))!;
    await db.put(
      'encryptedDocs',
      (await cipher.encrypt(Y.encodeStateAsUpdate(old))).sealed,
      `${ORG}/page-1@L1`
    );
    await view.close();
    const again = openView();
    await synced(again);
    await settle();
    expect(again.sealed.notices.value.unusedCopy).toBe(false);
    expect(await hasLocalCopy({ ...(await target('L1')), encrypted: true })).toBe(true);
  });
});

describe('entries that do not open', () => {
  it('give one notice for the page, and editing goes on', async () => {
    const wrongKey = await generateKey();
    const junk = await Promise.all(
      [1, 2, 3].map(() => sealSyncEntry(wrongKey, ORG, 0, new Uint8Array([0, 0])))
    );
    serverArray().push(junk);
    const view = openView();
    await synced(view);
    expect(view.sealed.notices.value).toEqual({
      saveProblem: null,
      unreadable: true,
      unusedCopy: false,
    });
    write(inner(view), 'goes on');
    await saved(view);
    expect(serverArray().length).toBe(4);
  });
});
