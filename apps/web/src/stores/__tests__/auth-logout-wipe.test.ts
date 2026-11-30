import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { setActivePinia, createPinia } from 'pinia';
import type { User } from '@librediary/shared';
import { useAuthStore } from '../auth';
import { openLocalDb, OFFLINE_QUEUE_STORAGE_KEY, closeLocalDb } from '@/services/local-db';
import { createCacheStorage } from '@/test/cache-storage';

vi.mock('@/services', () => ({
  authService: { logout: vi.fn().mockResolvedValue(undefined) },
}));

const user = { id: 'user-1', email: 'a@example.com', name: 'A' } as User;

describe('logout wipes local data (real wipe)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('caches', createCacheStorage());
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('leaves no IndexedDB database or user-data cache behind', async () => {
    await (await openLocalDb('user-1')).put('meta', 'x', 'k');
    for (const name of ['page-content', 'api-cache', 'uploads-cache']) {
      await (await caches.open(name)).put('https://app.example.com/a', new Response('a'));
    }
    localStorage.setItem(OFFLINE_QUEUE_STORAGE_KEY, '[]');

    const store = useAuthStore();
    store.setUser(user);
    await store.logout();

    expect(await indexedDB.databases()).toEqual([]);
    expect(await caches.keys()).toEqual([]);
    expect(localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY)).toBeNull();
    expect(store.user).toBeNull();
  });

  it('keeps local data when the session expires', async () => {
    await (await openLocalDb('user-1')).put('meta', 'x', 'k');
    localStorage.setItem(OFFLINE_QUEUE_STORAGE_KEY, '[]');

    const store = useAuthStore();
    store.setUser(user);
    store.expireSession();

    expect(store.user).toBeNull();
    expect((await indexedDB.databases()).map((d) => d.name)).toEqual(['librediary:user-1']);
    expect(localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY)).toBe('[]');
  });
});
