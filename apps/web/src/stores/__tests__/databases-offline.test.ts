import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { setActivePinia, createPinia } from 'pinia';
import type { DatabaseRow, DatabaseWithRelations, User } from '@librediary/shared';
import { OUTBOX_RETRY_BASE_MS, useDatabasesStore } from '../databases';
import { useAuthStore } from '../auth';
import { ApiError } from '@/services/api';
import { closeLocalDb } from '@/services/local-db';
import { listConflicts, listOutbox } from '@/services/database-offline';

const { mockService } = vi.hoisted(() => ({
  mockService: {
    getDatabase: vi.fn(),
    createRow: vi.fn(),
    updateRow: vi.fn(),
    deleteRow: vi.fn(),
  },
}));
vi.mock('@/services', () => ({ databasesService: mockService }));
vi.mock('@/services/databases.service', () => ({ databasesService: mockService }));

const { toast } = vi.hoisted(() => ({
  toast: { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

const USER = 'user-1';
const ORG = 'org-1';
const DB = 'db-1';
const offline = () => new ApiError('NETWORK_ERROR', 'Unable to reach the server');

function row(id: string, cells: Record<string, unknown>, version = 0, position = 0): DatabaseRow {
  return {
    id,
    databaseId: DB,
    position,
    cells,
    version,
    createdById: USER,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    recurrenceRule: null,
    recurrenceStatus: null,
    nextOccurrenceAt: null,
    recurrenceParentId: null,
  };
}

function database(rows: DatabaseRow[]): DatabaseWithRelations {
  return {
    id: DB,
    organizationId: ORG,
    pageId: null,
    name: 'Tasks',
    properties: [],
    views: [],
    rows,
  } as unknown as DatabaseWithRelations;
}

function signIn() {
  const auth = useAuthStore();
  auth.user = { id: USER } as User;
  auth.currentOrganizationId = ORG;
}

const stores: ReturnType<typeof useDatabasesStore>[] = [];

/** A fresh store, as after a page reload. */
function reload() {
  setActivePinia(createPinia());
  signIn();
  const store = useDatabasesStore();
  stores.push(store);
  return store;
}

/** Let queued promise and IndexedDB work finish (works with fake timers too). */
async function drain() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Let the background snapshot write finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
}

describe('databases store offline editing', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    for (const fn of Object.values(mockService)) fn.mockReset();
    for (const fn of Object.values(toast)) fn.mockReset();
    setOnline(true);
  });

  afterEach(async () => {
    // reset() stops the retry timers of every store made in the test
    for (const store of stores.splice(0)) store.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  it('opens a database from its local copy when the network is down', async () => {
    mockService.getDatabase.mockResolvedValueOnce({ database: database([row('r1', { t: 'A' })]) });
    await reload().fetchDatabase(DB);
    await settle();

    const store = reload();
    mockService.getDatabase.mockRejectedValueOnce(offline());
    await store.fetchDatabase(DB);

    expect(store.fromLocalCopy).toBe(true);
    expect(store.rows.map((r) => r.cells)).toEqual([{ t: 'A' }]);
  });

  it('still fails when there is no network and no local copy', async () => {
    const store = reload();
    mockService.getDatabase.mockRejectedValueOnce(offline());
    await expect(store.fetchDatabase(DB)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('queues offline changes, shows them at once and keeps them after a reload', async () => {
    mockService.getDatabase.mockResolvedValueOnce({
      database: database([row('r1', { t: 'A' }, 2), row('r2', { t: 'X' })]),
    });
    let store = reload();
    await store.fetchDatabase(DB);
    await settle();

    setOnline(false);
    mockService.createRow.mockRejectedValue(offline());
    mockService.updateRow.mockRejectedValue(offline());
    mockService.deleteRow.mockRejectedValue(offline());
    const created = await store.createRow({ cells: { t: 'N' } });
    await store.updateRowCell('r1', 't', 'B');
    await store.deleteRow('r2');

    expect(store.pendingCount).toBe(3);
    expect(store.rows.map((r) => [r.id, r.cells])).toEqual([
      ['r1', { t: 'B' }],
      [created.id, { t: 'N' }],
    ]);
    const [, update] = await listOutbox(USER, ORG, DB);
    expect(update).toMatchObject({ kind: 'update', baseVersion: 2, baseCells: { t: 'A' } });

    // Reload with no network: the copy plus the queued changes
    store = reload();
    mockService.getDatabase.mockRejectedValueOnce(offline());
    await store.fetchDatabase(DB);
    expect(store.pendingCount).toBe(3);
    expect(store.rows.map((r) => r.id)).toEqual(['r1', created.id]);
  });

  it('keeps the changes that the rate limit refused and sends them on a timer', async () => {
    mockService.getDatabase.mockResolvedValue({
      database: database([row('r1', { t: 'A' }), row('r2', { t: 'X' })]),
    });
    const store = reload();
    await store.fetchDatabase(DB);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const limited = new ApiError('RATE_LIMIT_EXCEEDED', 'Too many requests');
    for (const fn of [mockService.createRow, mockService.updateRow, mockService.deleteRow]) {
      fn.mockRejectedValue(limited);
    }

    await store.updateRowCell('r1', 't', 'B');
    await drain();
    const created = await store.createRow({ cells: { t: 'N' } });
    await store.deleteRow('r2');
    await drain();

    expect(store.rows.map((r) => [r.id, r.cells])).toEqual([
      ['r1', { t: 'B' }],
      [created.id, { t: 'N' }],
    ]);
    expect(await listOutbox(USER)).toHaveLength(3);

    mockService.updateRow.mockResolvedValue({ row: row('r1', { t: 'B' }, 1), conflicts: [] });
    mockService.createRow.mockResolvedValue({ row: row(created.id, { t: 'N' }, 1) });
    mockService.deleteRow.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(OUTBOX_RETRY_BASE_MS);
    await drain();

    expect(await listOutbox(USER)).toEqual([]);
  });

  it.each(['createRow', 'deleteRow'] as const)(
    'queues a refused %s with nothing queued before it',
    async (method) => {
      mockService.getDatabase.mockResolvedValue({ database: database([row('r1', { t: 'A' })]) });
      const store = reload();
      await store.fetchDatabase(DB);
      mockService[method].mockRejectedValue(new ApiError('RATE_LIMIT_EXCEEDED', 'Too many'));

      if (method === 'createRow') await store.createRow({ cells: { t: 'N' } });
      else await store.deleteRow('r1');

      expect(await listOutbox(USER)).toHaveLength(1);
    }
  );

  it('queues later changes behind earlier ones, even when online again', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);

    // The browser says online, but the server cannot be reached
    mockService.updateRow.mockRejectedValue(offline());
    await store.updateRowCell('r1', 't', 'B');
    const directCalls = () =>
      mockService.updateRow.mock.calls.filter(([, , , input]) => !('baseCells' in input)).length;
    await store.updateRowCell('r1', 't', 'C');
    await drain();

    expect(directCalls()).toBe(1); // C was queued, not sent around the queue
    expect((await listOutbox(USER)).map((e) => e.kind === 'update' && e.cells)).toEqual([
      { t: 'B' },
      { t: 'C' },
    ]);
  });

  it('replays the outbox on sync, then reloads the rows from the server', async () => {
    mockService.getDatabase.mockResolvedValueOnce({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);
    setOnline(false);
    mockService.updateRow.mockRejectedValueOnce(offline());
    await store.updateRowCell('r1', 't', 'B');
    setOnline(true);

    mockService.updateRow.mockResolvedValueOnce({ row: row('r1', { t: 'B' }, 1), conflicts: [] });
    mockService.getDatabase.mockResolvedValueOnce({
      database: database([row('r1', { t: 'B' }, 1)]),
    });
    const result = await store.syncOutbox();

    expect(result?.applied).toHaveLength(1);
    expect(store.pendingCount).toBe(0);
    expect(store.rows[0]!.version).toBe(1);
    expect(await listOutbox(USER)).toEqual([]);
  });

  it('counts the queued changes of every database for the header status', async () => {
    mockService.getDatabase.mockResolvedValueOnce({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);
    setOnline(false);
    mockService.updateRow.mockRejectedValue(offline());

    await store.updateRowCell('r1', 't', 'B');
    expect(store.totalPending).toBe(1);

    // A fresh store (a reload) counts from the local outbox
    const fresh = reload();
    await fresh.refreshTotals();
    expect(fresh.totalPending).toBe(1);
    expect(fresh.totalConflicts).toBe(0);
  });

  it('runs one replay at a time', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);
    setOnline(false);
    mockService.updateRow.mockRejectedValueOnce(offline());
    await store.updateRowCell('r1', 't', 'B');
    setOnline(true);
    mockService.updateRow.mockResolvedValue({ row: row('r1', { t: 'B' }, 1), conflicts: [] });

    const [a, b] = await Promise.all([store.syncOutbox(), store.syncOutbox()]);
    expect(b).toBe(a); // the second call joined the first replay
    expect(mockService.updateRow).toHaveBeenCalledTimes(2); // the failed try and one replay
  });

  it('retries a stopped replay on a timer, with no online event', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    mockService.updateRow.mockRejectedValue(offline()); // direct try and first replay
    await store.updateRowCell('r1', 't', 'B');
    await drain();
    expect(await listOutbox(USER)).toHaveLength(1);

    mockService.updateRow.mockResolvedValue({ row: row('r1', { t: 'B' }, 1), conflicts: [] });
    await vi.advanceTimersByTimeAsync(OUTBOX_RETRY_BASE_MS);
    await drain();

    expect(await listOutbox(USER)).toEqual([]);
    expect(store.pendingCount).toBe(0);
  });

  it('sends a change queued while online without waiting for an online event', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);

    // One lost request, then the server answers again
    mockService.updateRow
      .mockRejectedValueOnce(offline())
      .mockResolvedValue({ row: row('r1', { t: 'B' }, 1), conflicts: [] });
    await store.updateRowCell('r1', 't', 'B');
    await drain();

    expect(await listOutbox(USER)).toEqual([]);
  });

  it('sends a change queued during a replay in the next round', async () => {
    mockService.getDatabase.mockResolvedValue({
      database: database([row('r1', { t: 'A' }), row('r2', { t: 'X' })]),
    });
    const store = reload();
    await store.fetchDatabase(DB);
    setOnline(false);
    mockService.updateRow.mockRejectedValueOnce(offline());
    await store.updateRowCell('r1', 't', 'B');
    setOnline(true);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    mockService.updateRow.mockImplementation(async (_o, _d, rowId: string) => {
      if (rowId === 'r1') await gate;
      return { row: row(rowId, {}, 1), conflicts: [] };
    });
    const sync = store.syncOutbox();
    await drain();
    await store.updateRowCell('r2', 't', 'Y'); // queued behind the running replay
    release();
    await sync;
    await drain();

    expect(await listOutbox(USER)).toEqual([]);
    expect(mockService.updateRow).toHaveBeenCalledWith(ORG, DB, 'r2', expect.anything());
  });

  it('tells the user when the server refused queued changes', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([row('r1', { t: 'A' })]) });
    const store = reload();
    await store.fetchDatabase(DB);
    setOnline(false);
    mockService.updateRow.mockRejectedValueOnce(offline());
    await store.updateRowCell('r1', 't', 'B');

    setOnline(true);
    mockService.updateRow.mockRejectedValueOnce(new ApiError('ROW_NOT_FOUND', 'gone'));
    const result = await store.syncOutbox();

    expect(result?.dropped).toHaveLength(1);
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('does not replay while the browser is offline', async () => {
    setOnline(false);
    const store = reload();
    expect(await store.syncOutbox()).toBeNull();
  });

  it('shows a conflict from the replay, and restores the overwritten value on request', async () => {
    mockService.getDatabase.mockResolvedValue({
      database: database([row('r1', { status: 'Done' }, 3)]),
    });
    const store = reload();
    await store.fetchDatabase(DB);
    setOnline(false);
    mockService.updateRow.mockRejectedValueOnce(offline());
    await store.updateRowCell('r1', 'status', 'Open');
    setOnline(true);

    mockService.updateRow.mockResolvedValueOnce({
      row: row('r1', { status: 'Open' }, 5),
      conflicts: [{ propertyId: 'status', overwritten: 'Blocked' }],
    });
    mockService.getDatabase.mockResolvedValue({
      database: database([row('r1', { status: 'Open' }, 5)]),
    });
    await store.syncOutbox();

    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(store.conflicts).toEqual([
      expect.objectContaining({ rowId: 'r1', propertyId: 'status', overwritten: 'Blocked' }),
    ]);

    mockService.updateRow.mockResolvedValueOnce({
      row: row('r1', { status: 'Blocked' }, 6),
      conflicts: [],
    });
    await store.restoreConflict(store.conflicts[0]!);

    expect(mockService.updateRow).toHaveBeenLastCalledWith(ORG, DB, 'r1', {
      cells: { status: 'Blocked' },
    });
    expect(store.conflicts).toEqual([]);
    expect(await listConflicts(USER, ORG, DB)).toEqual([]);
  });

  it('online with nothing queued: sends at once with a client id and an idempotency key', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([]) });
    const store = reload();
    await store.fetchDatabase(DB);
    mockService.createRow.mockImplementation(async (_o, _d, input: { id: string }) => ({
      row: row(input.id, {}),
    }));

    const created = await store.createRow({ cells: {} });

    const [, , input, key] = mockService.createRow.mock.calls[0]!;
    expect(input.id).toBe(created.id);
    expect(key).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(input.id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(store.pendingCount).toBe(0);
  });

  it('does not queue a create the server refused', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([]) });
    const store = reload();
    await store.fetchDatabase(DB);
    mockService.createRow.mockRejectedValueOnce(new ApiError('VALIDATION_ERROR', 'bad'));

    await expect(store.createRow({ cells: {} })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(store.rows).toEqual([]);
    expect(await listOutbox(USER)).toEqual([]);
  });

  it('does not queue a change the server refused', async () => {
    mockService.getDatabase.mockResolvedValue({ database: database([row('r1', {})]) });
    const store = reload();
    await store.fetchDatabase(DB);
    mockService.updateRow.mockRejectedValueOnce(new ApiError('VALIDATION_ERROR', 'bad'));

    await expect(store.updateRowCell('r1', 't', 'B')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(store.pendingCount).toBe(0);
    expect(await listOutbox(USER)).toEqual([]);
  });
});
