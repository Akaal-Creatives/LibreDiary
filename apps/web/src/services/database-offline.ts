/**
 * Offline editing of databases.
 *
 * - Each database opened in this browser keeps a snapshot (schema, views and
 *   rows) in `snapshots`, keyed `{orgId}/database/{databaseId}`, so it opens
 *   with no network.
 * - Row creates, cell updates and row deletes made while offline go into the
 *   `dbOutbox` store and replay in order on reconnect. A create carries a
 *   client-made row id and an Idempotency-Key made when it was queued, so a
 *   retried replay never makes a second row.
 * - A cell update carries the row version and the cell values it started
 *   from. When the server says the edit overwrote another change (rule D2),
 *   the overwritten value is kept in `dbConflicts` until the user dismisses
 *   or restores it.
 *
 * Every write takes an epoch (localWriteEpoch()) so nothing lands after a wipe.
 */

import type { DatabaseRow, DatabaseWithRelations, RowCellConflict } from '@librediary/shared';
import { ApiError } from './api';
import { WORKSPACE_REFUSALS } from './offline-errors';
import { databasesService } from './databases.service';
import {
  localWriteEpoch,
  openLocalDb,
  openLocalDbForWrite,
  type DbConflictRecord,
  type DbOutboxEntry,
  type NewDbOutboxEntry,
} from './local-db';

export type { DbConflictRecord, DbOutboxEntry, NewDbOutboxEntry } from './local-db';

function databaseKey(orgId: string, databaseId: string): string {
  return `${orgId}/${databaseId}`;
}

function snapshotKey(orgId: string, databaseId: string): string {
  return `${orgId}/database/${databaseId}`;
}

function conflictKey(orgId: string, databaseId: string, rowId: string, propertyId: string): string {
  return `${orgId}/${databaseId}/${rowId}/${propertyId}`;
}

/** A random id for a client-made row or an Idempotency-Key. */
export function newClientId(): string {
  return crypto.randomUUID();
}

// ===========================================
// Snapshots
// ===========================================

/** Save the server's copy of a database (without pending local changes). */
export async function saveDatabaseSnapshot(
  userId: string,
  orgId: string,
  database: DatabaseWithRelations,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  await db.put('snapshots', database, snapshotKey(orgId, database.id));
}

export async function loadDatabaseSnapshot(
  userId: string,
  orgId: string,
  databaseId: string
): Promise<DatabaseWithRelations | null> {
  const db = await openLocalDb(userId);
  const value = await db.get('snapshots', snapshotKey(orgId, databaseId));
  if (value === undefined) return null;
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as { id?: unknown }).id !== databaseId ||
    !Array.isArray((value as { rows?: unknown }).rows)
  ) {
    // Written only by saveDatabaseSnapshot: any other shape is a bug
    throw new Error(`Damaged database snapshot for ${databaseId}`);
  }
  return value as DatabaseWithRelations;
}

// ===========================================
// Outbox
// ===========================================

/** Queue a change. Resolves false when a wipe ran since `epoch`. */
export async function enqueueChange(
  userId: string,
  entry: NewDbOutboxEntry,
  epoch: number = localWriteEpoch()
): Promise<boolean> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  await db.add('dbOutbox', entry as DbOutboxEntry);
  return true;
}

/** Queued changes in the order they were made; one database, or all of them. */
export async function listOutbox(
  userId: string,
  orgId?: string,
  databaseId?: string
): Promise<DbOutboxEntry[]> {
  const db = await openLocalDb(userId);
  const all = await db.getAll('dbOutbox');
  if (orgId === undefined || databaseId === undefined) return all;
  return all.filter((e) => e.orgId === orgId && e.databaseId === databaseId);
}

/** How many changes and conflicts the user has, in every database. */
export async function countOfflineState(
  userId: string
): Promise<{ pending: number; conflicts: number }> {
  const db = await openLocalDb(userId);
  const [pending, conflicts] = await Promise.all([db.count('dbOutbox'), db.count('dbConflicts')]);
  return { pending, conflicts };
}

async function removeOutboxEntry(userId: string, seq: number, epoch: number): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  await db.delete('dbOutbox', seq);
}

/**
 * The rows as they look with the queued changes applied, in queue order.
 * A create that the server already has (same id) is not added twice.
 */
export function applyOutbox(rows: DatabaseRow[], entries: DbOutboxEntry[]): DatabaseRow[] {
  let result = [...rows];
  for (const entry of entries) {
    switch (entry.kind) {
      case 'create':
        if (!result.some((r) => r.id === entry.row.id)) result.push(entry.row);
        break;
      case 'update':
        result = result.map((r) =>
          r.id === entry.rowId ? { ...r, cells: { ...r.cells, ...entry.cells } } : r
        );
        break;
      case 'delete':
        result = result.filter((r) => r.id !== entry.rowId);
        break;
      default: {
        const never: never = entry;
        throw new Error(`Unknown outbox entry: ${JSON.stringify(never)}`);
      }
    }
  }
  return result;
}

// ===========================================
// Conflicts
// ===========================================

export async function listConflicts(
  userId: string,
  orgId: string,
  databaseId: string
): Promise<DbConflictRecord[]> {
  const db = await openLocalDb(userId);
  return db.getAllFromIndex('dbConflicts', 'byDatabase', databaseKey(orgId, databaseId));
}

async function saveConflicts(
  userId: string,
  entry: DbOutboxEntry,
  conflicts: RowCellConflict[],
  epoch: number
): Promise<void> {
  if (conflicts.length === 0) return;
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const tx = db.transaction('dbConflicts', 'readwrite');
  for (const c of conflicts) {
    const record: DbConflictRecord = {
      key: conflictKey(entry.orgId, entry.databaseId, entry.rowId, c.propertyId),
      database: databaseKey(entry.orgId, entry.databaseId),
      orgId: entry.orgId,
      databaseId: entry.databaseId,
      rowId: entry.rowId,
      propertyId: c.propertyId,
      overwritten: c.overwritten,
      at: new Date().toISOString(),
    };
    await tx.store.put(record);
  }
  await tx.done;
}

export async function removeConflict(
  userId: string,
  key: string,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  await db.delete('dbConflicts', key);
}

// ===========================================
// Replay
// ===========================================

/**
 * Errors after which the change can never succeed: the change is dropped and
 * reported. Every other error (network, sign-in, server fault, a create still
 * running) stops the replay; the change stays queued for the next try.
 */
const PERMANENT_ERRORS = new Set([
  'VALIDATION_ERROR',
  'DATABASE_NOT_FOUND',
  'ROW_NOT_FOUND',
  'ROW_ID_TAKEN',
  'IDEMPOTENCY_KEY_REUSED',
  'INVALID_IDEMPOTENCY_KEY',
  'FORBIDDEN',
  'NOT_FOUND',
  ...WORKSPACE_REFUSALS,
]);

export interface ReplayResult {
  /** Changes the server accepted. */
  applied: DbOutboxEntry[];
  /** Changes the server refused for good, with the error code. */
  dropped: { entry: DbOutboxEntry; code: string }[];
  /** Cells whose overwritten value was kept as a conflict. */
  conflicts: number;
  /** The replay stopped early; the remaining changes wait for the next try. */
  stopped: boolean;
}

async function send(entry: DbOutboxEntry): Promise<RowCellConflict[]> {
  switch (entry.kind) {
    case 'create':
      await databasesService.createRow(
        entry.orgId,
        entry.databaseId,
        { id: entry.row.id, cells: entry.row.cells },
        entry.idempotencyKey
      );
      return [];
    case 'update': {
      const data = await databasesService.updateRow(entry.orgId, entry.databaseId, entry.rowId, {
        cells: entry.cells,
        baseVersion: entry.baseVersion,
        baseCells: entry.baseCells,
      });
      return data.conflicts;
    }
    case 'delete':
      try {
        await databasesService.deleteRow(entry.orgId, entry.databaseId, entry.rowId);
      } catch (error) {
        // Already gone: the delete did what it had to
        if (!(error instanceof ApiError && error.code === 'ROW_NOT_FOUND')) throw error;
      }
      return [];
    default: {
      const never: never = entry;
      throw new Error(`Unknown outbox entry: ${JSON.stringify(never)}`);
    }
  }
}

/** Name of the Web Lock that lets one tab at a time replay a user's outbox. */
function outboxLockName(userId: string): string {
  return `librediary:db-outbox:${userId}`;
}

/**
 * Send every queued change of the user, oldest first, one at a time. A change
 * leaves the outbox only after the server answered it. Tabs of the same user
 * share the outbox: a Web Lock lets one replay run at a time, and the next one
 * reads the outbox after the lock is free, so no change is sent twice.
 */
export async function replayOutbox(
  userId: string,
  epoch: number = localWriteEpoch()
): Promise<ReplayResult> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return replayUnlocked(userId, epoch);
  return locks.request(outboxLockName(userId), () => replayUnlocked(userId, epoch));
}

async function replayUnlocked(userId: string, epoch: number): Promise<ReplayResult> {
  const result: ReplayResult = { applied: [], dropped: [], conflicts: 0, stopped: false };
  const entries = await listOutbox(userId);
  for (const entry of entries) {
    if (entry.seq === undefined) throw new Error('Outbox entry without a sequence number');
    if (!(await openLocalDbForWrite(userId, epoch))) {
      result.stopped = true;
      break;
    }
    let conflicts: RowCellConflict[];
    try {
      conflicts = await send(entry);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (!PERMANENT_ERRORS.has(error.code)) {
        result.stopped = true;
        break;
      }
      await removeOutboxEntry(userId, entry.seq, epoch);
      result.dropped.push({ entry, code: error.code });
      continue;
    }
    await saveConflicts(userId, entry, conflicts, epoch);
    await removeOutboxEntry(userId, entry.seq, epoch);
    result.applied.push(entry);
    result.conflicts += conflicts.length;
  }
  return result;
}
