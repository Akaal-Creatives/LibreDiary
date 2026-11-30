/**
 * Local IndexedDB store for offline data.
 *
 * One database per user, named `librediary:{userId}`. Every LibreDiary
 * IndexedDB database must start with LOCAL_DB_PREFIX, so that wipeLocalData()
 * can find and delete it on logout and on encryption lock.
 */

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const LOCAL_DB_PREFIX = 'librediary:';
export const LOCAL_DB_VERSION = 2;

/** localStorage key of the quick-capture offline queue. */
export const OFFLINE_QUEUE_STORAGE_KEY = 'librediary:offline-queue';

export interface LocalDbSchema extends DBSchema {
  /** Small key/value records about the local store itself. */
  meta: {
    key: string;
    value: unknown;
  };
  /**
   * Yjs state of pages in encrypted workspaces, keyed `{orgId}/{pageId}`.
   * The value is one update, encrypted with the workspace key. Pages in
   * other workspaces use y-indexeddb, one database per page.
   */
  encryptedDocs: {
    key: string;
    value: Uint8Array;
  };
}

export type LocalDb = IDBPDatabase<LocalDbSchema>;

export function localDbName(userId: string): string {
  if (!userId || /[\s/]/.test(userId)) {
    throw new Error(`Invalid user id for the local database: "${userId}"`);
  }
  return `${LOCAL_DB_PREFIX}${userId}`;
}

/**
 * Schema migrations. Each step runs once, in order, from the stored version
 * up to LOCAL_DB_VERSION. Add a new `if (oldVersion < N)` block per version;
 * never edit an old block.
 */
function upgrade(db: IDBPDatabase<LocalDbSchema>, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore('meta');
  }
  if (oldVersion < 2) {
    db.createObjectStore('encryptedDocs');
  }
}

let current: { name: string; db: Promise<LocalDb> } | null = null;

/**
 * Open (or reuse) the local database for a user. Opening for a different
 * user closes the previous connection first.
 */
export async function openLocalDb(userId: string): Promise<LocalDb> {
  const name = localDbName(userId);
  if (current?.name === name) return current.db;

  await closeLocalDb();

  const db = openDB<LocalDbSchema>(name, LOCAL_DB_VERSION, {
    upgrade: (database, oldVersion) => upgrade(database, oldVersion),
    // Another tab wants to upgrade or delete this database: let it.
    blocking: () => {
      void closeLocalDb();
    },
    terminated: () => {
      if (current?.name === name) current = null;
    },
  });
  current = { name, db };

  try {
    return await db;
  } catch (error) {
    if (current?.name === name) current = null;
    throw error;
  }
}

/** Close the open connection, if any. Deleting a database waits for this. */
export async function closeLocalDb(): Promise<void> {
  const open = current;
  current = null;
  if (!open) return;
  // If the open failed, openLocalDb() already threw to its caller and there
  // is no connection to close.
  const db = await open.db.catch(() => null);
  db?.close();
}
