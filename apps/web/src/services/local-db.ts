/**
 * Local IndexedDB store for offline data.
 *
 * One database per user, named `librediary:{userId}`. Every LibreDiary
 * IndexedDB database must start with LOCAL_DB_PREFIX, so that wipeLocalData()
 * can find and delete it on logout and on encryption lock.
 */

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { DatabaseRow } from '@librediary/shared';
import type { Sealed } from './workspace-key';

export const LOCAL_DB_PREFIX = 'librediary:';
export const LOCAL_DB_VERSION = 6;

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
    value: StoredCopy;
  };
  /**
   * One record per page with a local copy, keyed `{orgId}/{pageId}`: when it
   * was last opened, its size and whether the user keeps it offline. The
   * offline cache evicts by these records.
   */
  cachedPages: {
    key: string;
    value: CachedPageRecord;
    indexes: { byOrg: string };
  };
  /**
   * Workspace data for offline use, keyed `{orgId}/tree`, `{orgId}/favorites`
   * and `{orgId}/database/{databaseId}`. Page records here never hold htmlContent.
   */
  snapshots: {
    key: string;
    value: unknown;
  };
  /** Database row changes waiting for the server, in the order they were made. */
  dbOutbox: {
    key: number;
    value: DbOutboxEntry;
  };
  /** Cell values an offline edit overwrote on the server (rule D2). */
  dbConflicts: {
    key: string;
    value: DbConflictRecord;
    indexes: { byDatabase: string };
  };
  /** Images added to a page offline, waiting for upload; keyed by the client-made id. */
  uploadOutbox: {
    key: string;
    value: UploadOutboxEntry;
  };
  /** Page title and icon changes made offline, one entry per page. */
  pageOutbox: {
    key: string;
    value: PageOutboxEntry;
  };
}

export interface PageOutboxEntry {
  /** `{orgId}/{pageId}` */
  key: string;
  orgId: string;
  pageId: string;
  /** Titles are not encrypted on the server, so they are plain text here too. */
  patch: { title?: string; icon?: string | null };
  /** ISO 8601 UTC. Later on every change, so a replay can tell a changed entry. */
  queuedAt: string;
}

export interface UploadOutboxEntry {
  /** Client-made; also the Idempotency-Key and the `pending-upload:{id}` image src. */
  id: string;
  orgId: string;
  pageId: string | null;
  name: string;
  type: string;
  /** The file bytes; when `encrypted`, the ciphertext that the queue sends (upload-offline.ts). */
  data: Uint8Array;
  encrypted: boolean;
  /** The number of the workspace key that sealed `data`. Absent: the first key. */
  keyEpoch?: number;
  /** ISO 8601 UTC. */
  queuedAt: string;
  /** Set once the server stored the file; the entry then waits for the page to swap the src. */
  url?: string;
}

interface DbOutboxBase {
  /** Set by IndexedDB (auto-increment): the replay order. */
  seq?: number;
  orgId: string;
  databaseId: string;
  rowId: string;
  /** ISO 8601 UTC. */
  queuedAt: string;
}

/** A queued row change. */
export type DbOutboxEntry =
  | (DbOutboxBase & {
      kind: 'create';
      /** The row as shown locally; its id is client-made. */
      row: DatabaseRow;
      /** Made when queued, so every retry sends the same key. */
      idempotencyKey: string;
    })
  | (DbOutboxBase & {
      kind: 'update';
      cells: Record<string, unknown>;
      /** Row version and cell values before the edit. */
      baseVersion: number;
      baseCells: Record<string, unknown>;
    })
  | (DbOutboxBase & { kind: 'delete' });

export type NewDbOutboxEntry = DbOutboxEntry extends infer E
  ? E extends DbOutboxEntry
    ? Omit<E, 'seq'>
    : never
  : never;

export interface DbConflictRecord {
  /** `{orgId}/{databaseId}/{rowId}/{propertyId}` */
  key: string;
  /** `{orgId}/{databaseId}`, for the byDatabase index. */
  database: string;
  orgId: string;
  databaseId: string;
  rowId: string;
  propertyId: string;
  /** The server value that the offline edit replaced. */
  overwritten: unknown;
  /** ISO 8601 UTC. */
  at: string;
}

/** The sealed copy of a page. Bytes alone: the first key of the workspace sealed them. */
export type StoredCopy = Uint8Array | Sealed<Uint8Array>;

export interface CachedPageRecord {
  orgId: string;
  pageId: string;
  /** The copy is in `encryptedDocs`, not in a y-indexeddb database. */
  encrypted: boolean;
  /** Size of the Yjs state when it was last measured. */
  bytes: number;
  /** Epoch milliseconds. */
  lastOpenedAt: number;
  /** Kept offline by the user: never evicted. */
  kept: boolean;
  /** The Yjs history of the copy; absent for a copy of a page that was not live. */
  lineage?: string;
  /** The copy holds text or annotations that the page lacks: never evicted. */
  localOnly?: boolean;
  /** Size of the base kept for the offline check of this copy (see offline-base.ts). */
  baseBytes?: number;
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
  if (oldVersion < 3) {
    db.createObjectStore('cachedPages').createIndex('byOrg', 'orgId');
    db.createObjectStore('snapshots');
  }
  if (oldVersion < 4) {
    db.createObjectStore('dbOutbox', { keyPath: 'seq', autoIncrement: true });
    db.createObjectStore('dbConflicts', { keyPath: 'key' }).createIndex('byDatabase', 'database');
  }
  if (oldVersion < 5) {
    db.createObjectStore('uploadOutbox', { keyPath: 'id' });
  }
  if (oldVersion < 6) {
    db.createObjectStore('pageOutbox', { keyPath: 'key' });
  }
}

interface Connection {
  name: string;
  db: Promise<LocalDb>;
}

let current: Connection | null = null;

// Incremented by wipeLocalData() before its first await. A write that
// started before a wipe must not land after it.
let writeEpoch = 0;

const wipeListeners = new Set<() => void>();

/** Run `listener` after every wipe: counts held in memory are then wrong. */
export function onLocalWipe(listener: () => void): void {
  wipeListeners.add(listener);
}

/** Called by wipeLocalData() when it has deleted. */
export function notifyLocalWipe(): void {
  wipeListeners.forEach((listener) => listener());
}

/** Mark the start of a local write; pass the result to localWriteAllowed(). */
export function localWriteEpoch(): number {
  return writeEpoch;
}

export function localWriteAllowed(epoch: number): boolean {
  return epoch === writeEpoch;
}

/** Refuse every local write that started before now. Synchronous. */
export function invalidateLocalWrites(): void {
  writeEpoch++;
}

/**
 * Open the user's database for a write that started at `epoch`.
 * Resolves null when a wipe ran since then: the caller must not write.
 */
export async function openLocalDbForWrite(userId: string, epoch: number): Promise<LocalDb | null> {
  if (!localWriteAllowed(epoch)) return null;
  const db = await openLocalDb(userId);
  return localWriteAllowed(epoch) ? db : null;
}

/**
 * Open (or reuse) the local database for a user. Opening for a different
 * user closes the previous connection first.
 */
export async function openLocalDb(userId: string): Promise<LocalDb> {
  const name = localDbName(userId);
  if (current?.name === name) return current.db;

  // No await before `current` is set: a second call made meanwhile would open
  // a connection that nothing closes, and a delete would wait for it for ever.
  const connection: Connection = {
    name,
    db: closeLocalDb().then(() =>
      openDB<LocalDbSchema>(name, LOCAL_DB_VERSION, {
        upgrade: (database, oldVersion) => upgrade(database, oldVersion),
        // Another tab wants to upgrade or delete this database: let it.
        blocking: () => void close(connection),
        terminated: () => forget(connection),
      })
    ),
  };
  current = connection;

  try {
    return await connection.db;
  } catch (error) {
    forget(connection);
    throw error;
  }
}

function forget(connection: Connection): void {
  if (current === connection) current = null;
}

async function close(connection: Connection): Promise<void> {
  forget(connection);
  // If the open failed, openLocalDb() already threw to its caller and there
  // is no connection to close.
  const db = await connection.db.catch(() => null);
  db?.close();
}

/** Close the open connection, if any. Deleting a database waits for this. */
export async function closeLocalDb(): Promise<void> {
  if (current) await close(current);
}
