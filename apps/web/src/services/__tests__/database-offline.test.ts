import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import type { DatabaseRow, DatabaseWithRelations } from '@librediary/shared';
import { ApiError } from '../api';
import { closeLocalDb, invalidateLocalWrites, localWriteEpoch } from '../local-db';

const { mockService } = vi.hoisted(() => ({
  mockService: { createRow: vi.fn(), updateRow: vi.fn(), deleteRow: vi.fn() },
}));
vi.mock('../databases.service', () => ({ databasesService: mockService }));

import {
  applyOutbox,
  enqueueChange,
  listConflicts,
  listOutbox,
  loadDatabaseSnapshot,
  removeConflict,
  replayOutbox,
  saveDatabaseSnapshot,
  type NewDbOutboxEntry,
} from '../database-offline';

const USER = 'user-1';
const ORG = 'org-1';
const DB = 'db-1';

function row(id: string, cells: Record<string, unknown> = {}, position = 0): DatabaseRow {
  return {
    id,
    databaseId: DB,
    position,
    cells,
    version: 0,
    createdById: USER,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    recurrenceRule: null,
    recurrenceStatus: null,
    nextOccurrenceAt: null,
    recurrenceParentId: null,
  };
}

const base = { orgId: ORG, databaseId: DB, queuedAt: '2026-12-01T00:00:00.000Z' };

function create(id: string, cells: Record<string, unknown> = {}): NewDbOutboxEntry {
  return { ...base, kind: 'create', rowId: id, row: row(id, cells), idempotencyKey: `key-${id}` };
}

function update(
  rowId: string,
  cells: Record<string, unknown>,
  baseCells: Record<string, unknown>,
  baseVersion = 0
): NewDbOutboxEntry {
  return { ...base, kind: 'update', rowId, cells, baseCells, baseVersion };
}

function del(rowId: string): NewDbOutboxEntry {
  return { ...base, kind: 'delete', rowId };
}

describe('database-offline', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    mockService.createRow.mockReset().mockResolvedValue({ row: {} });
    mockService.updateRow.mockReset().mockResolvedValue({ row: {}, conflicts: [] });
    mockService.deleteRow.mockReset().mockResolvedValue({ message: 'ok' });
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  describe('snapshots', () => {
    it('saves and loads the server copy of a database', async () => {
      const database = { id: DB, rows: [row('r1')], properties: [], views: [] };
      await saveDatabaseSnapshot(USER, ORG, database as unknown as DatabaseWithRelations);
      expect(await loadDatabaseSnapshot(USER, ORG, DB)).toEqual(database);
      expect(await loadDatabaseSnapshot(USER, ORG, 'db-other')).toBeNull();
    });

    it('writes nothing after a wipe started', async () => {
      const epoch = localWriteEpoch();
      invalidateLocalWrites();
      const database = { id: DB, rows: [], properties: [], views: [] };
      await saveDatabaseSnapshot(USER, ORG, database as unknown as DatabaseWithRelations, epoch);
      expect(await loadDatabaseSnapshot(USER, ORG, DB)).toBeNull();
    });
  });

  describe('outbox', () => {
    it('keeps the queued changes after the database is closed and opened again', async () => {
      await enqueueChange(USER, create('r1', { t: 'A' }));
      await enqueueChange(USER, update('r1', { t: 'B' }, { t: 'A' }));
      await closeLocalDb(); // a page reload closes the connection

      const entries = await listOutbox(USER, ORG, DB);
      expect(entries.map((e) => e.kind)).toEqual(['create', 'update']);
      expect(entries[0]!.seq).toBeLessThan(entries[1]!.seq!);
    });

    it('refuses to queue after a wipe started', async () => {
      const epoch = localWriteEpoch();
      invalidateLocalWrites();
      expect(await enqueueChange(USER, create('r1'), epoch)).toBe(false);
      expect(await listOutbox(USER)).toEqual([]);
    });

    it('lists the changes of one database only', async () => {
      await enqueueChange(USER, create('r1'));
      await enqueueChange(USER, { ...create('r2'), databaseId: 'db-2' });
      expect((await listOutbox(USER, ORG, DB)).map((e) => e.rowId)).toEqual(['r1']);
      expect(await listOutbox(USER)).toHaveLength(2);
    });
  });

  describe('applyOutbox', () => {
    it('shows creates, updates and deletes in queue order', async () => {
      await enqueueChange(USER, create('new', { t: 'N' }));
      await enqueueChange(USER, update('r1', { t: 'B' }, { t: 'A' }));
      await enqueueChange(USER, del('r2'));
      await enqueueChange(USER, update('new', { t: 'N2' }, { t: 'N' }));

      const rows = applyOutbox(
        [row('r1', { t: 'A', keep: 1 }), row('r2')],
        await listOutbox(USER, ORG, DB)
      );

      expect(rows.map((r) => [r.id, r.cells])).toEqual([
        ['r1', { t: 'B', keep: 1 }],
        ['new', { t: 'N2' }],
      ]);
    });

    it('does not add a created row twice when the server already has it', async () => {
      await enqueueChange(USER, create('r1', { t: 'local' }));
      const rows = applyOutbox([row('r1', { t: 'server' })], await listOutbox(USER));
      expect(rows).toHaveLength(1);
    });
  });

  describe('replayOutbox', () => {
    it('sends the changes oldest first and empties the outbox', async () => {
      await enqueueChange(USER, create('r1', { t: 'A' }));
      await enqueueChange(USER, update('r1', { t: 'B' }, { t: 'A' }));
      await enqueueChange(USER, del('r1'));
      const order: string[] = [];
      mockService.createRow.mockImplementation(async () => order.push('create'));
      mockService.updateRow.mockImplementation(async () => {
        order.push('update');
        return { row: {}, conflicts: [] };
      });
      mockService.deleteRow.mockImplementation(async () => order.push('delete'));

      const result = await replayOutbox(USER);

      expect(order).toEqual(['create', 'update', 'delete']);
      expect(result).toMatchObject({ conflicts: 0, stopped: false, dropped: [] });
      expect(result.applied).toHaveLength(3);
      expect(await listOutbox(USER)).toEqual([]);
    });

    it('sends a create with its client row id and the key made when it was queued', async () => {
      await enqueueChange(USER, create('r1', { t: 'A' }));
      await replayOutbox(USER);
      expect(mockService.createRow).toHaveBeenCalledWith(
        ORG,
        DB,
        { id: 'r1', cells: { t: 'A' } },
        'key-r1'
      );
    });

    it('retries a create with the same id and key after a lost response', async () => {
      await enqueueChange(USER, create('r1'));
      mockService.createRow.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'down'));

      const first = await replayOutbox(USER);
      expect(first.stopped).toBe(true);
      expect(await listOutbox(USER)).toHaveLength(1);

      await replayOutbox(USER);
      const [a, b] = mockService.createRow.mock.calls;
      expect(b).toEqual(a);
      expect(await listOutbox(USER)).toEqual([]);
    });

    it('stops at the first change that cannot reach the server and keeps the rest', async () => {
      await enqueueChange(USER, update('r1', { t: 'B' }, { t: 'A' }));
      await enqueueChange(USER, del('r2'));
      mockService.updateRow.mockRejectedValueOnce(new ApiError('UNAUTHORIZED', 'signed out'));

      const result = await replayOutbox(USER);

      expect(result.stopped).toBe(true);
      expect(mockService.deleteRow).not.toHaveBeenCalled();
      expect((await listOutbox(USER)).map((e) => e.kind)).toEqual(['update', 'delete']);
    });

    it('drops a change the server refuses for good and goes on', async () => {
      await enqueueChange(USER, update('gone', { t: 'B' }, { t: 'A' }));
      await enqueueChange(USER, del('r2'));
      mockService.updateRow.mockRejectedValueOnce(new ApiError('ROW_NOT_FOUND', 'gone'));

      const result = await replayOutbox(USER);

      expect(result.dropped).toEqual([
        { entry: expect.objectContaining({ rowId: 'gone' }), code: 'ROW_NOT_FOUND' },
      ]);
      expect(mockService.deleteRow).toHaveBeenCalled();
      expect(await listOutbox(USER)).toEqual([]);
    });

    it.each(['ORG_NOT_FOUND', 'NOT_ORG_MEMBER', 'INSUFFICIENT_ROLE'])(
      'drops a change refused with %s, reports it and sends the next one',
      async (code) => {
        await enqueueChange(USER, update('r1', { t: 'B' }, { t: 'A' }));
        await enqueueChange(USER, del('r2'));
        mockService.updateRow.mockRejectedValueOnce(new ApiError(code, 'no'));

        const result = await replayOutbox(USER);

        expect(result.dropped.map((d) => d.code)).toEqual([code]);
        expect(result.applied.map((e) => e.rowId)).toEqual(['r2']);
        expect(await listOutbox(USER)).toEqual([]);
      }
    );

    it.each(['NETWORK_ERROR', 'INTERNAL_ERROR', 'ROW_BUSY', 'ROW_CREATE_IN_PROGRESS'])(
      'stops on %s and keeps the change',
      async (code) => {
        await enqueueChange(USER, update('r1', { t: 'B' }, { t: 'A' }));
        mockService.updateRow.mockRejectedValueOnce(new ApiError(code, 'later'));

        const result = await replayOutbox(USER);

        expect(result).toMatchObject({ stopped: true, dropped: [] });
        expect(await listOutbox(USER)).toHaveLength(1);
      }
    );

    it('counts a delete of a row that is already gone as done', async () => {
      await enqueueChange(USER, del('r1'));
      mockService.deleteRow.mockRejectedValueOnce(new ApiError('ROW_NOT_FOUND', 'gone'));

      const result = await replayOutbox(USER);

      expect(result.applied).toHaveLength(1);
      expect(result.dropped).toEqual([]);
    });

    it('does not treat a programmer error as a server answer', async () => {
      await enqueueChange(USER, del('r1'));
      mockService.deleteRow.mockRejectedValueOnce(new TypeError('bug'));
      await expect(replayOutbox(USER)).rejects.toThrow('bug');
      expect(await listOutbox(USER)).toHaveLength(1);
    });

    it('sends an update with its base and keeps the overwritten values (rule D2)', async () => {
      await enqueueChange(USER, update('r1', { status: 'Open' }, { status: 'Done' }, 3));
      mockService.updateRow.mockResolvedValueOnce({
        row: {},
        conflicts: [{ propertyId: 'status', overwritten: 'Blocked' }],
      });

      const result = await replayOutbox(USER);

      expect(mockService.updateRow).toHaveBeenCalledWith(ORG, DB, 'r1', {
        cells: { status: 'Open' },
        baseVersion: 3,
        baseCells: { status: 'Done' },
      });
      expect(result.conflicts).toBe(1);
      const [conflict] = await listConflicts(USER, ORG, DB);
      expect(conflict).toMatchObject({
        key: `${ORG}/${DB}/r1/status`,
        rowId: 'r1',
        propertyId: 'status',
        overwritten: 'Blocked',
      });

      await removeConflict(USER, conflict!.key);
      expect(await listConflicts(USER, ORG, DB)).toEqual([]);
    });

    it('holds a Web Lock per user, so two tabs never replay at the same time', async () => {
      const request = vi.fn((_name: string, fn: () => Promise<unknown>) => fn());
      vi.stubGlobal('navigator', { ...navigator, locks: { request } });
      await enqueueChange(USER, del('r1'));

      await replayOutbox(USER);

      expect(request).toHaveBeenCalledWith('librediary:db-outbox:user-1', expect.any(Function));
      expect(mockService.deleteRow).toHaveBeenCalledTimes(1);
    });

    it('sends nothing twice when a second tab replays after the first', async () => {
      // A real lock: the second request waits for the first to finish
      let queue = Promise.resolve();
      const request = vi.fn((_name: string, fn: () => Promise<unknown>) => {
        const run = queue.then(fn);
        queue = run.then(
          () => undefined,
          () => undefined
        );
        return run;
      });
      vi.stubGlobal('navigator', { ...navigator, locks: { request } });
      await enqueueChange(USER, del('r1'));

      const [first, second] = await Promise.all([replayOutbox(USER), replayOutbox(USER)]);

      expect(mockService.deleteRow).toHaveBeenCalledTimes(1);
      expect(first.applied).toHaveLength(1);
      expect(second.applied).toHaveLength(0);
    });

    it('stops without sending when a wipe started', async () => {
      await enqueueChange(USER, del('r1'));
      const epoch = localWriteEpoch();
      invalidateLocalWrites();

      const result = await replayOutbox(USER, epoch);

      expect(result.stopped).toBe(true);
      expect(mockService.deleteRow).not.toHaveBeenCalled();
    });
  });
});
