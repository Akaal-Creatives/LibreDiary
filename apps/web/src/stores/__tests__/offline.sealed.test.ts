// A kept page of a workspace with content format 2, refreshed with no editor open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import { generateKey, sealSyncEntry } from '@librediary/shared/crypto';
import { ENTRY_KIND_UPDATE, ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { hub } from '@/test/fake-hub';

vi.mock('@hocuspocus/provider', async () => ({
  HocuspocusProvider: (await import('@/test/fake-hub')).FakeProvider,
}));
const pages = vi.hoisted(() => ({ getPage: vi.fn() }));
vi.mock('@/services/pages.service', () => ({ pagesService: pages }));
/** What happens between the read of the key and its first use. */
const keyRead = vi.hoisted(() => ({ then: () => undefined as void }));
vi.mock('@/composables/useWorkspaceCipher', async (importOriginal) => {
  const original = await importOriginal<typeof WorkspaceCipher>();
  return {
    ...original,
    workspaceEntryCipher: async (orgId: string, keyEpoch?: number) => {
      const cipher = await original.workspaceEntryCipher(orgId, keyEpoch);
      keyRead.then();
      return cipher;
    },
  };
});
vi.stubEnv('VITE_API_URL', 'http://localhost:3000');

import type * as WorkspaceCipher from '@/composables/useWorkspaceCipher';
import { useAuthStore } from '../auth';
import { KeepOfflineError, useOfflineStore } from '../offline';
import { workspaceCipher, workspaceEntryCipher } from '@/composables/useWorkspaceCipher';
import { useEncryption } from '@/composables/useEncryption';
import { updateRequired } from '@/services/client-version';
import { openEnvelopeState } from '@/services/e2ee-doc';
import { closeLocalDb } from '@/services/local-db';
import { hasLocalCopy, openLocalDoc, readLocalCopy } from '@/services/local-ydoc';
import { readBase, writeBase } from '@/services/offline-base';
import {
  ORG,
  USER,
  lockWorkspace,
  rotateKey,
  signIn,
  unlockWith,
} from '@/test/encrypted-workspace';
import { cipherOf, holds, textOf, write } from '@/test/envelope-pages';
import { copyOf } from '@/test/yjs-pages';

const NAME = `${ORG}/page-1/L1/e2ee2`;
const MARKER = 'ZEBRA-MARKER-7f3a';
const workspace = (contentFormat = 2) =>
  signIn({ [ORG]: { isEncrypted: true, hasFileKeys: true, contentFormat } });

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ success: true, data: { token: 't', expiresIn: 300_000 } }))
  );
  setActivePinia(createPinia());
  hub.reset();
  updateRequired.value = false;
  workspace();
  useAuthStore().entryMaxBytes = 100_000;
  await unlockWith();
  pages.getPage.mockResolvedValue({ page: { syncState: 'SYNCED', yjsLineage: 'L1' } });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  keyRead.then = () => undefined;
  hub.reset();
  vi.restoreAllMocks();
  await closeLocalDb();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const target = async () => ({
  userId: USER,
  orgId: ORG,
  pageId: 'page-1',
  lineage: 'L1~e2ee2',
  cipher: (await workspaceCipher(ORG))!,
});
const entry = async (doc: Y.Doc, since?: Uint8Array) =>
  (await workspaceEntryCipher(ORG))!.seal(ENTRY_KIND_UPDATE, Y.encodeStateAsUpdate(doc, since));
const array = (doc: Y.Doc) => doc.getArray<Uint8Array>(ENVELOPE_ARRAY);

async function pageOnServer(text: string) {
  const page = new Y.Doc();
  write(page, text);
  array(hub.doc(NAME)).push([await entry(page)]);
  return page;
}

/** An edit that this device sealed while it was offline. */
async function offlineEdit(from: Y.Doc, text: string, unsent = false) {
  const mine = copyOf(from);
  const before = Y.encodeStateVector(mine);
  write(mine, text);
  const envelope = new Y.Doc();
  const copy = await openLocalDoc(envelope, await target());
  array(envelope).push([await entry(mine, before)]);
  copy.setUnsent(unsent);
  await copy.destroy();
}

async function opened(envelope: Y.Doc) {
  const { doc } = await openEnvelopeState(
    Y.encodeStateAsUpdate(envelope),
    (await workspaceEntryCipher(ORG))!
  );
  return textOf(doc);
}

describe('a kept page that syncs as sealed entries', () => {
  it('is downloaded sealed, with a readable base for the next offline edits', async () => {
    await pageOnServer(MARKER);
    await useOfflineStore().toggleKeep('page-1');
    expect(hub.providers.every(({ options }) => options.name === NAME)).toBe(true);
    const copy = (await readLocalCopy(await target()))!;
    expect(array(copy).length).toBe(1);
    expect(holds(Y.encodeStateAsUpdate(copy), MARKER)).toBe(false);
    const base = new Y.Doc();
    Y.applyUpdate(base, (await readBase(await target()))!);
    expect(textOf(base)).toContain(MARKER);
  });

  it('is downloaded under the new name when the workspace changed its key', async () => {
    const page = await pageOnServer(MARKER);
    const next = await rotateKey();
    const entry = await cipherOf(next, 2).seal(ENTRY_KIND_UPDATE, Y.encodeStateAsUpdate(page));
    array(hub.doc(`${NAME}.2`)).push([entry]);
    hub.refuseName = (name) => (name === `${NAME}.2` ? null : 'update-or-reload');
    await useOfflineStore().toggleKeep('page-1');
    const copy = (await readLocalCopy({ ...(await target()), lineage: 'L1~e2ee2.2' }))!;
    expect(await opened(copy)).toContain(MARKER);
    expect(await hasLocalCopy({ ...(await target()), encrypted: true })).toBe(false);
  });

  it('sends the offline edits that only this device made, sealed', async () => {
    const page = await pageOnServer('start');
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    await offlineEdit(page, MARKER);
    await store.syncKeptPages();
    expect(await opened(hub.doc(NAME))).toContain(MARKER);
    expect(hub.sent.some((part) => holds(part, MARKER))).toBe(false);
  });

  it('never sends the offline edits of a page that the server changed too', async () => {
    const page = await pageOnServer('start');
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    await offlineEdit(page, 'by the device');
    const theirs = copyOf(page);
    const before = Y.encodeStateVector(theirs);
    write(theirs, 'by the others');
    array(hub.doc(NAME)).push([await entry(theirs, before)]);
    await store.syncKeptPages();
    expect(await opened(hub.doc(NAME))).not.toContain('by the device');
    expect(await opened((await readLocalCopy(await target()))!)).toContain('by the device');
  });

  it('never sends offline edits when a part of the server page does not open', async () => {
    const page = await pageOnServer('start');
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    await offlineEdit(page, 'by the device');
    const junk = await sealSyncEntry(await generateKey(), ORG, 0, new Uint8Array([0, 0]));
    array(hub.doc(NAME)).push([junk]);
    await store.syncKeptPages();
    expect(array(hub.doc(NAME)).length).toBe(2);
    expect(await opened((await readLocalCopy(await target()))!)).toContain('by the device');
  });

  it('keeps the old base when the server refuses the edits', async () => {
    const page = await pageOnServer('start');
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    await writeBase(await target(), Y.encodeStateAsUpdate(page), true);
    await offlineEdit(page, 'refused');
    hub.refuse = () => 'document-full';
    await store.syncKeptPages();
    const base = new Y.Doc();
    Y.applyUpdate(base, (await readBase(await target()))!);
    expect(textOf(base)).not.toContain('refused');
    expect(await opened((await readLocalCopy(await target()))!)).toContain('refused');
  });

  it('opens nothing when a lock comes just after the key was read', async () => {
    await pageOnServer(MARKER);
    const page = { userId: USER, orgId: ORG, pageId: 'page-1', lineage: 'L1~e2ee2' };
    keyRead.then = () => useEncryption().clearKeys();
    await expect(useOfflineStore().downloadPage('page-1')).rejects.toThrow(KeepOfflineError);
    expect(hub.providers).toHaveLength(0);
    expect(await hasLocalCopy({ ...page, encrypted: true })).toBe(false);
  });

  it('that sent the edits of this device is in sync for the next visit', async () => {
    const page = await pageOnServer('start');
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    await offlineEdit(page, 'sent by the download', true);
    const unsent = async () => {
      const copy = await openLocalDoc(new Y.Doc(), await target());
      await copy.stop();
      return copy.unsent;
    };
    expect(await unsent()).toBe(true);
    await store.syncKeptPages();
    expect(await opened(hub.doc(NAME))).toContain('sent by the download');
    expect(await unsent()).toBe(false);
  });

  it('opens no provider without a key, a limit or a known format', async () => {
    useAuthStore().entryMaxBytes = null;
    await expect(useOfflineStore().downloadPage('page-1')).rejects.toThrow('how large');
    workspace(3);
    await expect(useOfflineStore().downloadPage('page-1')).rejects.toThrow('cannot sync');
    workspace(2);
    lockWorkspace();
    await expect(useOfflineStore().downloadPage('page-1')).rejects.toThrow(KeepOfflineError);
    expect(hub.providers).toHaveLength(0);
  });
});
