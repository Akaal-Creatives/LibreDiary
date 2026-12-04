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
import {
  LOCAL_DB_PREFIX,
  OFFLINE_QUEUE_STORAGE_KEY,
  closeLocalDb,
  invalidateLocalWrites,
  localDbName,
  notifyLocalWipe,
  openLocalDb,
} from './local-db';
import { YDOC_DB_META_PREFIX, stopAllLocalDocs } from './local-ydoc';

async function localDbNames(userId: string | undefined): Promise<string[]> {
  if (typeof indexedDB.databases === 'function') {
    const all = await indexedDB.databases();
    return all
      .map((info) => info.name)
      .filter((name): name is string => !!name && name.startsWith(LOCAL_DB_PREFIX));
  }
  // No databases() (older browsers): delete the user's own database and the
  // page databases it recorded.
  if (!userId) return [];
  const db = await openLocalDb(userId);
  const keys = await db.getAllKeys('meta');
  const pageDbs = keys
    .filter((key) => key.startsWith(YDOC_DB_META_PREFIX))
    .map((key) => key.slice(YDOC_DB_META_PREFIX.length));
  return [localDbName(userId), ...pageDbs];
}

/**
 * @param userId the signed-in user, used when the browser cannot list databases
 * @throws AggregateError listing every step that failed; the other steps still run
 */
export async function wipeLocalData(userId?: string): Promise<void> {
  const failures: unknown[] = [];

  // Refuse pending local writes and stop local page persistence before
  // anything else (and before the first await), so no write lands after the
  // wipe or under a zeroed key.
  invalidateLocalWrites();
  const stopped = stopAllLocalDocs();

  localStorage.removeItem(OFFLINE_QUEUE_STORAGE_KEY);

  if (typeof indexedDB !== 'undefined') {
    await stopped;
    const names = await localDbNames(userId).catch((error: unknown) => {
      failures.push(error);
      return [];
    });
    // A database with an open connection cannot be deleted.
    await closeLocalDb();
    const results = await Promise.allSettled(names.map((name) => deleteDB(name)));
    for (const r of results) if (r.status === 'rejected') failures.push(r.reason);
  }

  if (typeof caches !== 'undefined') {
    const results = await Promise.allSettled(USER_DATA_CACHES.map((name) => caches.delete(name)));
    for (const r of results) if (r.status === 'rejected') failures.push(r.reason);
  }

  notifyLocalWipe();

  if (failures.length > 0) {
    throw new AggregateError(failures, 'Failed to wipe local data');
  }
}
