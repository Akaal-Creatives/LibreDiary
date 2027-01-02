// A device copy belongs to one Yjs history: the copy of before a page was live is never
// opened as the copy of the live page, and is never lost by the cache limit while it
// holds text that the page lacks.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { generateKey } from '@librediary/shared/crypto';
import { useEncryption } from '@/composables/useEncryption';
import {
  hasLocalCopy,
  openLocalDoc,
  readLocalCopy,
  removeLocalCopy,
  ydocDbName,
  docLockName,
  type DocCipher,
  type LocalDocTarget,
} from '../local-ydoc';
import { closeLocalDb, openLocalDb } from '../local-db';
import {
  OFFLINE_SETTINGS_STORAGE_KEY,
  enforceCacheLimit,
  markCopyLocalOnly,
} from '../offline-cache';
import { createCacheStorage } from '@/test/cache-storage';

const target = (lineage: string | null, cipher: DocCipher | null = null): LocalDocTarget => ({
  userId: 'user-1',
  orgId: 'org-1',
  pageId: 'page-1',
  cipher,
  lineage,
});

async function write(t: LocalDocTarget, text: string): Promise<void> {
  const doc = new Y.Doc();
  const persistence = await openLocalDoc(doc, t);
  doc.getText('t').insert(0, text);
  await persistence.destroy();
  doc.destroy();
}

async function read(t: LocalDocTarget): Promise<string | null> {
  const doc = await readLocalCopy(t);
  const text = doc ? doc.getText('t').toString() : null;
  doc?.destroy();
  return text;
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('caches', createCacheStorage());
});
afterEach(async () => {
  await closeLocalDb();
  vi.unstubAllGlobals();
});

describe('names of the copies', () => {
  it('differ by history, for the database and for the lock', () => {
    expect(ydocDbName('u', 'o', 'p')).toBe('librediary:ydoc:u:o/p');
    expect(ydocDbName('u', 'o', 'p', 'L1')).toBe('librediary:ydoc:u:o/p@L1');
    expect(docLockName('u', 'o', 'p', 'L1')).not.toBe(docLockName('u', 'o', 'p'));
  });

  it('refuse a history with a character that would make two names meet', () => {
    expect(() => ydocDbName('u', 'o', 'p', 'a/b')).toThrow();
    expect(() => ydocDbName('u', 'o', 'p', 'a b')).toThrow();
  });
});

describe('two copies of one page', () => {
  it('stay apart: text of the copy of before never appears in the live copy', async () => {
    await write(target(null), 'typed before the page was live');
    await write(target('L1'), 'the live body');

    expect(await read(target('L1'))).toBe('the live body');
    expect(await read(target(null))).toBe('typed before the page was live');
    expect(await read(target('L2'))).toBeNull();
  });

  it('also apart in an encrypted workspace', async () => {
    const key = await generateKey();
    const { encryptBinary, decryptBinary } = useEncryption();
    const cipher: DocCipher = {
      encrypt: (d) => encryptBinary(d, { key, keyEpoch: 1 }),
      decrypt: ({ sealed }) => decryptBinary(sealed, key),
    };
    await write(target(null, cipher), 'before');
    await write(target('L1', cipher), 'live');

    expect(await read(target(null, cipher))).toBe('before');
    expect(await read(target('L1', cipher))).toBe('live');
    const db = await openLocalDb('user-1');
    expect((await db.getAllKeys('encryptedDocs')).sort()).toEqual([
      'org-1/page-1',
      'org-1/page-1@L1',
    ]);
  });

  it('are read with no record, no database made, and nothing open', async () => {
    await write(target(null), 'before');
    const db = await openLocalDb('user-1');
    const before = await db.get('cachedPages', 'org-1/page-1');

    await read(target(null));

    expect(await db.get('cachedPages', 'org-1/page-1')).toEqual(before);
    expect(await hasLocalCopy({ ...target('L9'), encrypted: false })).toBe(false);
    expect(await readLocalCopy(target('L9'))).toBeNull();
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(
      'librediary:ydoc:user-1:org-1/page-1@L9'
    );
  });

  it('keep one record for the page, for the copy that was opened last', async () => {
    await write(target(null), 'before');
    await write(target('L1'), 'live');

    const db = await openLocalDb('user-1');
    expect(await db.get('cachedPages', 'org-1/page-1')).toMatchObject({ lineage: 'L1' });
  });
});

describe('removing the copy of before', () => {
  it('deletes that copy only, and leaves the live copy and its record', async () => {
    await write(target(null), 'before');
    await write(target('L1'), 'live');

    const removed = await removeLocalCopy({ ...target(null), encrypted: false });

    expect(removed).toBe(true);
    expect(await read(target(null))).toBeNull();
    expect(await read(target('L1'))).toBe('live');
    const db = await openLocalDb('user-1');
    expect(await db.get('cachedPages', 'org-1/page-1')).toMatchObject({ lineage: 'L1' });
  });

  it('leaves a copy that is open', async () => {
    const doc = new Y.Doc();
    const open = await openLocalDoc(doc, target(null));

    expect(await removeLocalCopy({ ...target(null), encrypted: false })).toBe(false);

    await open.destroy();
  });

  it('works while the live copy of the page is open', async () => {
    await write(target(null), 'before');
    const doc = new Y.Doc();
    const live = await openLocalDoc(doc, target('L1'));

    const removed = await removeLocalCopy({ ...target(null), encrypted: false });

    expect(removed).toBe(true);
    expect(await hasLocalCopy({ ...target(null), encrypted: false })).toBe(false);
    await live.destroy();
  });
});

describe('the cache limit', () => {
  const limit = (bytes: number) =>
    localStorage.setItem(
      OFFLINE_SETTINGS_STORAGE_KEY,
      JSON.stringify({ cacheLimitBytes: bytes, autoSync: true })
    );

  it('never deletes a copy that holds text the page lacks', async () => {
    await write(target(null), 'x'.repeat(2000));
    expect(await markCopyLocalOnly('user-1', 'org-1', 'page-1', null, true)).toBe(true);
    limit(100);

    const evicted = await enforceCacheLimit('user-1');

    expect(evicted).toEqual([]);
    expect(await read(target(null))).toBe('x'.repeat(2000));
  });

  it('deletes it once the mark is gone', async () => {
    await write(target(null), 'x'.repeat(2000));
    await markCopyLocalOnly('user-1', 'org-1', 'page-1', null, true);
    await markCopyLocalOnly('user-1', 'org-1', 'page-1', null, false);
    limit(100);

    expect(await enforceCacheLimit('user-1')).toHaveLength(1);
  });

  it('marks the copy that the record names, not another one', async () => {
    await write(target('L1'), 'live');

    expect(await markCopyLocalOnly('user-1', 'org-1', 'page-1', null, true)).toBe(false);
    const db = await openLocalDb('user-1');
    expect(await db.get('cachedPages', 'org-1/page-1')).not.toHaveProperty('localOnly');
  });

  it('deletes the live copy by its own name', async () => {
    await write(target('L1'), 'x'.repeat(2000));
    limit(100);

    await enforceCacheLimit('user-1');

    expect(await hasLocalCopy({ ...target('L1'), encrypted: false })).toBe(false);
  });
});
