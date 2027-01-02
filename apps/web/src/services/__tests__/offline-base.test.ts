// The base, the gap and the held copy of the offline check live in the local database, go
// with the local copy of the page, and are sealed in an encrypted workspace.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import {
  GAP_LIMIT_MS,
  baseAllowsEditing,
  gapNeedsCheck,
  hasBase,
  listHeldOffline,
  readBase,
  readGap,
  readHeldOffline,
  removeHeldOffline,
  writeBase,
  writeGap,
  writeHeldOffline,
  clearGap,
  type OfflineTarget,
} from '../offline-base';
import { closeLocalDb, invalidateLocalWrites, openLocalDb } from '../local-db';
import { openLocalDoc, removeLocalCopy, type DocCipher } from '../local-ydoc';
import { listCachedPages, totalBytes } from '../offline-cache';
import { createCacheStorage } from '@/test/cache-storage';

/** Not a real cipher: it only has to change the bytes, and to refuse a changed copy. */
const cipher: DocCipher = {
  encrypt: async (data) => ({
    sealed: Uint8Array.from([...data].reverse().concat([255])),
    keyEpoch: 1,
  }),
  decrypt: async ({ sealed }) => Uint8Array.from([...sealed].slice(0, -1).reverse()),
};

const target = (over: Partial<OfflineTarget> = {}): OfflineTarget => ({
  userId: 'user-1',
  orgId: 'org-1',
  pageId: 'page-1',
  lineage: 'line-a',
  cipher: null,
  ...over,
});

const state = (text: string) => {
  const doc = new Y.Doc();
  doc.clientID = 7;
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
};

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('caches', createCacheStorage());
});
afterEach(async () => {
  await closeLocalDb();
  vi.unstubAllGlobals();
});

describe('the base', () => {
  it('is kept for one history only', async () => {
    await writeBase(target(), state('base'));
    expect(await readBase(target())).toEqual(state('base'));
    expect(await baseAllowsEditing(target())).toBe(false);
    expect(await readBase(target({ lineage: 'line-b' }))).toBeNull();
    expect(await hasBase(target())).toBe(true);
    expect(await hasBase(target({ lineage: 'line-b' }))).toBe(false);
  });

  it('is sealed in an encrypted workspace, and unreadable while it is locked', async () => {
    const t = target({ cipher });
    await writeBase(t, state('secret'));
    const db = await openLocalDb('user-1');
    const raw = (await db.get('meta', 'offline-base:org-1/page-1@line-a')) as {
      sealed: boolean;
      data: Uint8Array;
    };
    expect(raw.sealed).toBe(true);
    expect(raw.data).not.toEqual(state('secret'));
    expect(await readBase(t)).toEqual(state('secret'));
    // Locked: the workspace key is gone, so nothing can be read
    expect(await readBase(target({ cipher: null }))).toBeNull();
  });

  it('says whether the member could edit the page when it was in sync', async () => {
    await writeBase(target(), state('base'), true);
    expect(await baseAllowsEditing(target())).toBe(true);
    expect(await baseAllowsEditing(target({ lineage: 'line-b' }))).toBe(false);
    await writeBase(target(), state('base'), false);
    expect(await baseAllowsEditing(target())).toBe(false);
  });

  it('is not written after a wipe of the local data', async () => {
    const epoch = 0;
    invalidateLocalWrites();
    await writeBase(target(), state('late'), true, epoch);
    expect(await readBase(target())).toBeNull();
  });

  it('refuses an id that could name another record', async () => {
    await expect(writeBase(target({ lineage: 'a/b' }), state('x'))).rejects.toThrow(/Invalid/);
    await expect(writeBase(target({ pageId: 'p@q' }), state('x'))).rejects.toThrow(/Invalid/);
  });

  it('is counted in the size of the offline pages, and goes with the local copy', async () => {
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
      lineage: 'line-a',
    });
    doc.getText('t').insert(0, 'page text');
    await copy.destroy();
    const before = totalBytes(await listCachedPages('user-1'));
    const base = state('a base of some size');
    await writeBase(target(), base);
    const after = totalBytes(await listCachedPages('user-1'));
    expect(after - before).toBe(base.byteLength);

    // Opening the page again measures the document and keeps the size of the base
    const again = await openLocalDoc(new Y.Doc(), {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
      lineage: 'line-a',
    });
    await again.destroy();
    expect(totalBytes(await listCachedPages('user-1')) - before).toBe(base.byteLength);

    await writeGap(target(), { since: 1, edited: true });
    expect(await removeLocalCopy({ ...target(), encrypted: false })).toBe(true);
    expect(await readBase(target())).toBeNull();
    expect(await readGap(target())).toBeNull();
    expect(totalBytes(await listCachedPages('user-1'))).toBe(0);
  });
});

describe('the gap', () => {
  it('is written, read and cleared', async () => {
    await writeGap(target(), { since: 1_000, edited: true });
    expect(await readGap(target())).toEqual({ since: 1_000, edited: true });
    expect(await readGap(target({ lineage: 'line-b' }))).toBeNull();
    await clearGap(target());
    expect(await readGap(target())).toBeNull();
  });

  it('is ignored when it cannot be read', async () => {
    const db = await openLocalDb('user-1');
    await db.put('meta', { since: 'soon' }, 'offline-gap:org-1/page-1@line-a');
    expect(await readGap(target())).toBeNull();
  });

  it('needs the check only after 30 seconds, and when it is unknown', () => {
    expect(gapNeedsCheck({ since: 0, edited: true }, GAP_LIMIT_MS)).toBe(false);
    expect(gapNeedsCheck({ since: 0, edited: true }, GAP_LIMIT_MS + 1)).toBe(true);
    expect(gapNeedsCheck({ since: 0, edited: true }, 5_000)).toBe(false);
    expect(gapNeedsCheck(null, 5_000)).toBe(true);
  });
});

describe('the held offline copy', () => {
  it('keeps the device and the base, sealed in an encrypted workspace, and lists it', async () => {
    const t = target({ cipher });
    await writeHeldOffline(t, { device: state('device'), base: state('base') });
    const read = await readHeldOffline(t);
    expect(read?.device).toEqual(state('device'));
    expect(read?.base).toEqual(state('base'));
    expect(await readHeldOffline(target({ cipher: null }))).toBeNull();
    expect(await listHeldOffline('user-1')).toEqual([
      { orgId: 'org-1', pageId: 'page-1', lineage: 'line-a' },
    ]);
    await removeHeldOffline(t);
    expect(await readHeldOffline(t)).toBeNull();
    expect(await listHeldOffline('user-1')).toEqual([]);
  });

  it('stays when the local copy of the page is removed', async () => {
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
      lineage: 'line-a',
    });
    await copy.destroy();
    await writeHeldOffline(target(), { device: state('only place'), base: null });
    await removeLocalCopy({ ...target(), encrypted: false });
    expect((await readHeldOffline(target()))?.device).toEqual(state('only place'));
  });
});
