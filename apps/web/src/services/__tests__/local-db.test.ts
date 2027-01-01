import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// Installs the IDB* globals that idb checks against.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { openDB } from 'idb';
import {
  LOCAL_DB_VERSION,
  OFFLINE_QUEUE_STORAGE_KEY,
  closeLocalDb,
  localDbName,
  openLocalDb,
} from '../local-db';
import { wipeLocalData } from '../local-wipe';
import { createCacheStorage } from '@/test/cache-storage';

async function dbNames(): Promise<string[]> {
  return (await indexedDB.databases()).map((d) => d.name ?? '').sort();
}

describe('local-db', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  it('names the database per user', () => {
    expect(localDbName('user-1')).toBe('librediary:user-1');
  });

  it('rejects an empty or path-like user id', () => {
    expect(() => localDbName('')).toThrow();
    expect(() => localDbName('a/b')).toThrow();
    expect(() => localDbName('a b')).toThrow();
  });

  it('creates the versioned schema', async () => {
    const db = await openLocalDb('user-1');
    expect(db.name).toBe('librediary:user-1');
    expect(db.version).toBe(LOCAL_DB_VERSION);
    expect([...db.objectStoreNames]).toEqual([
      'cachedPages',
      'dbConflicts',
      'dbOutbox',
      'encryptedDocs',
      'meta',
      'pageOutbox',
      'snapshots',
      'uploadOutbox',
    ]);

    await db.put('meta', 'v', 'k');
    expect(await db.get('meta', 'k')).toBe('v');
  });

  it('upgrades a version 1 database and keeps its data', async () => {
    const v1 = await openDB('librediary:user-1', 1, {
      upgrade: (db) => db.createObjectStore('meta'),
    });
    await v1.put('meta', 'kept', 'k');
    v1.close();

    const db = await openLocalDb('user-1');
    expect([...db.objectStoreNames]).toEqual([
      'cachedPages',
      'dbConflicts',
      'dbOutbox',
      'encryptedDocs',
      'meta',
      'pageOutbox',
      'snapshots',
      'uploadOutbox',
    ]);
    expect(await db.get('meta', 'k')).toBe('kept');
  });

  it('upgrades a version 2 database and keeps its documents', async () => {
    const v2 = await openDB('librediary:user-1', 2, {
      upgrade: (db) => {
        db.createObjectStore('meta');
        db.createObjectStore('encryptedDocs');
      },
    });
    await v2.put('encryptedDocs', new Uint8Array([1, 2, 3]), 'org-1/page-1');
    v2.close();

    const db = await openLocalDb('user-1');
    expect(db.version).toBe(LOCAL_DB_VERSION);
    expect(await db.get('encryptedDocs', 'org-1/page-1')).toEqual(new Uint8Array([1, 2, 3]));
    expect(db.transaction('cachedPages').store.indexNames.contains('byOrg')).toBe(true);
  });

  it('upgrades a version 3 database, keeps its snapshots and adds the outbox', async () => {
    const v3 = await openDB('librediary:user-1', 3, {
      upgrade: (db) => {
        db.createObjectStore('meta');
        db.createObjectStore('encryptedDocs');
        db.createObjectStore('cachedPages').createIndex('byOrg', 'orgId');
        db.createObjectStore('snapshots');
      },
    });
    await v3.put('snapshots', [{ id: 'p1' }], 'org-1/tree');
    v3.close();

    const db = await openLocalDb('user-1');
    expect(db.version).toBe(LOCAL_DB_VERSION);
    expect(await db.get('snapshots', 'org-1/tree')).toEqual([{ id: 'p1' }]);
    expect(db.transaction('dbOutbox').store.autoIncrement).toBe(true);
    expect(db.transaction('dbConflicts').store.indexNames.contains('byDatabase')).toBe(true);
  });

  it('upgrades a version 4 database, keeps its outbox and adds the upload queue', async () => {
    const v4 = await openDB('librediary:user-1', 4, {
      upgrade: (db) => {
        db.createObjectStore('meta');
        db.createObjectStore('encryptedDocs');
        db.createObjectStore('cachedPages').createIndex('byOrg', 'orgId');
        db.createObjectStore('snapshots');
        db.createObjectStore('dbOutbox', { keyPath: 'seq', autoIncrement: true });
        db.createObjectStore('dbConflicts', { keyPath: 'key' }).createIndex(
          'byDatabase',
          'database'
        );
      },
    });
    await v4.add('dbOutbox', { kind: 'delete', rowId: 'r1' });
    v4.close();

    const db = await openLocalDb('user-1');
    expect(db.version).toBe(LOCAL_DB_VERSION);
    expect(await db.getAll('dbOutbox')).toEqual([{ kind: 'delete', rowId: 'r1', seq: 1 }]);
    expect(db.transaction('uploadOutbox').store.keyPath).toBe('id');
  });

  it('upgrades a version 5 database, keeps its upload queue and adds the page outbox', async () => {
    const v5 = await openDB('librediary:user-1', 5, {
      upgrade: (db) => {
        db.createObjectStore('meta');
        db.createObjectStore('encryptedDocs');
        db.createObjectStore('cachedPages').createIndex('byOrg', 'orgId');
        db.createObjectStore('snapshots');
        db.createObjectStore('dbOutbox', { keyPath: 'seq', autoIncrement: true });
        db.createObjectStore('dbConflicts', { keyPath: 'key' }).createIndex(
          'byDatabase',
          'database'
        );
        db.createObjectStore('uploadOutbox', { keyPath: 'id' });
      },
    });
    await v5.add('uploadOutbox', { id: 'img-1' });
    v5.close();

    const db = await openLocalDb('user-1');
    expect(db.version).toBe(6);
    expect(await db.getAll('uploadOutbox')).toEqual([{ id: 'img-1' }]);
    expect(db.transaction('pageOutbox').store.keyPath).toBe('key');
  });

  it('reuses one connection per user and switches on a new user', async () => {
    const a = await openLocalDb('user-1');
    expect(await openLocalDb('user-1')).toBe(a);

    const b = await openLocalDb('user-2');
    expect(b.name).toBe('librediary:user-2');
    // The first connection is closed, so using it throws.
    expect(() => a.transaction('meta')).toThrow();
  });

  it('gives calls made at the same time one connection', async () => {
    const [a, b] = await Promise.all([openLocalDb('user-1'), openLocalDb('user-1')]);
    expect(a).toBe(b);
  });

  it('leaves only the last connection open when two users are opened at the same time', async () => {
    const [a, b] = await Promise.all([openLocalDb('user-1'), openLocalDb('user-2')]);
    expect(() => a.transaction('meta')).toThrow();
    expect(() => b.transaction('meta')).not.toThrow();
  });

  it('keeps data per user apart', async () => {
    await (await openLocalDb('user-1')).put('meta', 'one', 'k');
    await (await openLocalDb('user-2')).put('meta', 'two', 'k');
    expect(await (await openLocalDb('user-1')).get('meta', 'k')).toBe('one');
  });
});

describe('wipeLocalData', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('caches', createCacheStorage());
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  async function seed() {
    await (await openLocalDb('user-1')).put('meta', 'x', 'k');
    // Another user's database on the same device, and a non-LibreDiary one.
    (await openDB('librediary:user-2', 1, { upgrade: (db) => db.createObjectStore('s') })).close();
    (await openDB('other-app', 1, { upgrade: (db) => db.createObjectStore('s') })).close();

    for (const name of ['page-content', 'api-cache', 'uploads-cache', 'workbox-precache-v2']) {
      await (await caches.open(name)).put('https://app.example.com/x', new Response('x'));
    }
    localStorage.setItem(OFFLINE_QUEUE_STORAGE_KEY, '[{"id":"capture-1"}]');
  }

  it('removes every LibreDiary database, user-data cache and the queue', async () => {
    await seed();

    await wipeLocalData('user-1');

    expect(await dbNames()).toEqual(['other-app']);
    expect((await caches.keys()).sort()).toEqual(['workbox-precache-v2']);
    expect(localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY)).toBeNull();
  });

  it('closes the open connection so the delete is not blocked', async () => {
    const db = await openLocalDb('user-1');
    await wipeLocalData('user-1');
    expect(await dbNames()).toEqual([]);
    expect(() => db.transaction('meta')).toThrow();
  });

  it('ends when the database was opened by several calls at the same time', async () => {
    await Promise.all([openLocalDb('user-1'), openLocalDb('user-1'), openLocalDb('user-1')]);
    await wipeLocalData('user-1');
    expect(await dbNames()).toEqual([]);
  });

  it('falls back to the user database when databases() is missing', async () => {
    await seed();
    // Shadow the prototype method on this factory instance only.
    Object.defineProperty(indexedDB, 'databases', { value: undefined, configurable: true });

    await wipeLocalData('user-1');

    delete (indexedDB as { databases?: unknown }).databases;
    expect(await dbNames()).toEqual(['librediary:user-2', 'other-app']);
  });

  it('reports a failed step and still runs the others', async () => {
    await seed();
    vi.spyOn(caches, 'delete').mockRejectedValue(new Error('cache delete failed'));

    await expect(wipeLocalData('user-1')).rejects.toBeInstanceOf(AggregateError);

    expect(await dbNames()).toEqual(['other-app']);
    expect(localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY)).toBeNull();
  });
});
