/**
 * Remove every piece of user data the app keeps on this device: the
 * LibreDiary IndexedDB databases, the service worker's user-data caches and
 * the offline queue. The Workbox precache (the app shell) stays, so the app
 * still loads.
 *
 * Keep this module free of store imports: stores call it.
 */

import { deleteDB } from 'idb';
import { USER_DATA_CACHES } from '@/pwa/runtime-caching';
import { LOCAL_DB_PREFIX, OFFLINE_QUEUE_STORAGE_KEY, closeLocalDb, localDbName } from './local-db';

async function localDbNames(userId: string | undefined): Promise<string[]> {
  if (typeof indexedDB.databases === 'function') {
    const all = await indexedDB.databases();
    return all
      .map((info) => info.name)
      .filter((name): name is string => !!name && name.startsWith(LOCAL_DB_PREFIX));
  }
  // No databases() (older browsers): delete the user's own database only.
  return userId ? [localDbName(userId)] : [];
}

/**
 * @param userId the signed-in user, used when the browser cannot list databases
 * @throws AggregateError listing every step that failed; the other steps still run
 */
export async function wipeLocalData(userId?: string): Promise<void> {
  const failures: unknown[] = [];

  localStorage.removeItem(OFFLINE_QUEUE_STORAGE_KEY);

  if (typeof indexedDB !== 'undefined') {
    await closeLocalDb();
    try {
      const names = await localDbNames(userId);
      const results = await Promise.allSettled(names.map((name) => deleteDB(name)));
      for (const r of results) if (r.status === 'rejected') failures.push(r.reason);
    } catch (error) {
      failures.push(error);
    }
  }

  if (typeof caches !== 'undefined') {
    const results = await Promise.allSettled(USER_DATA_CACHES.map((name) => caches.delete(name)));
    for (const r of results) if (r.status === 'rejected') failures.push(r.reason);
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, 'Failed to wipe local data');
  }
}
