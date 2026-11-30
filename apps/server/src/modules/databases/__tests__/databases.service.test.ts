import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock prisma
const { mockPrisma, resetMocks } = vi.hoisted(() => {
  const mockPrisma = {
    database: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    databaseProperty: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      aggregate: vi.fn(),
      count: vi.fn(),
    },
    databaseRow: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      aggregate: vi.fn(),
    },
    databaseView: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      aggregate: vi.fn(),
      count: vi.fn(),
    },
    idempotencyKey: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(),
  };

  function resetMocks() {
    for (const model of Object.values(mockPrisma)) {
      if (typeof model === 'function') {
        (model as ReturnType<typeof vi.fn>).mockReset();
      } else {
        for (const method of Object.values(model)) {
          (method as ReturnType<typeof vi.fn>).mockReset();
        }
      }
    }
  }

  return { mockPrisma, resetMocks };
});

vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));

const { mockRecurrence } = vi.hoisted(() => ({
  mockRecurrence: { handleRowCompletion: vi.fn(), validateCompletionConfig: vi.fn() },
}));
vi.mock('../recurrence.service.js', () => mockRecurrence);

import { Prisma } from '../../../generated/prisma/client.js';
import {
  createDatabase,
  getDatabase,
  listDatabases,
  updateDatabase,
  deleteDatabase,
  createProperty,
  updateProperty,
  deleteProperty,
  reorderProperties,
  createRow,
  getRow,
  updateRow,
  bulkUpdateRows,
  deleteRow,
  reorderRows,
  bulkDeleteRows,
  createView,
  updateView,
  deleteView,
  reorderViews,
} from '../databases.service.js';

describe('Databases Service', () => {
  beforeEach(() => {
    resetMocks();
    // An interactive transaction runs its callback on the same mock client
    mockPrisma.$transaction.mockImplementation((arg: unknown) =>
      typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg as Promise<unknown>[])
    );
  });

  function prismaError(code: string) {
    return new Prisma.PrismaClientKnownRequestError(`prisma ${code}`, {
      code,
      clientVersion: 'test',
    });
  }

  // ===========================================
  // DATABASE CRUD
  // ===========================================

  describe('createDatabase', () => {
    it('should create a database with default Title property and Table view', async () => {
      const mockDb = { id: 'db-1', organizationId: 'org-1', name: 'My DB' };
      const mockResult = {
        ...mockDb,
        properties: [{ id: 'prop-1', name: 'Title', type: 'TEXT', position: 0 }],
        views: [{ id: 'view-1', name: 'Table view', type: 'TABLE', position: 0 }],
        rows: [],
      };

      mockPrisma.$transaction.mockImplementation(
        async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
          return fn(mockPrisma as unknown as typeof mockPrisma);
        }
      );
      mockPrisma.database.create.mockResolvedValue(mockDb);
      mockPrisma.databaseProperty.create.mockResolvedValue({});
      mockPrisma.databaseView.create.mockResolvedValue({});
      mockPrisma.database.findUniqueOrThrow.mockResolvedValue(mockResult);

      const result = await createDatabase('org-1', 'user-1', { name: 'My DB' });

      expect(result.properties).toHaveLength(1);
      expect(result.properties[0].name).toBe('Title');
      expect(result.properties[0].type).toBe('TEXT');
      expect(result.views).toHaveLength(1);
      expect(result.views[0].name).toBe('Table view');
      expect(result.views[0].type).toBe('TABLE');
    });

    it('should associate with a page if pageId is provided', async () => {
      mockPrisma.$transaction.mockImplementation(
        async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
          return fn(mockPrisma as unknown as typeof mockPrisma);
        }
      );
      mockPrisma.database.create.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.create.mockResolvedValue({});
      mockPrisma.databaseView.create.mockResolvedValue({});
      mockPrisma.database.findUniqueOrThrow.mockResolvedValue({ id: 'db-1', pageId: 'page-1' });

      await createDatabase('org-1', 'user-1', { name: 'DB', pageId: 'page-1' });

      expect(mockPrisma.database.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ pageId: 'page-1' }),
        })
      );
    });
  });

  describe('getDatabase', () => {
    it('should return database with relations', async () => {
      const mockResult = {
        id: 'db-1',
        organizationId: 'org-1',
        properties: [],
        views: [],
        rows: [],
      };
      mockPrisma.database.findFirst.mockResolvedValue(mockResult);

      const result = await getDatabase('org-1', 'db-1');
      expect(result.id).toBe('db-1');
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(getDatabase('org-1', 'db-999')).rejects.toThrow('DATABASE_NOT_FOUND');
    });
  });

  describe('listDatabases', () => {
    it('should return all databases for an organisation', async () => {
      const mockDbs = [{ id: 'db-1' }, { id: 'db-2' }];
      mockPrisma.database.findMany.mockResolvedValue(mockDbs);

      const result = await listDatabases('org-1');
      expect(result).toHaveLength(2);
    });
  });

  describe('updateDatabase', () => {
    it('should update database name', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.database.update.mockResolvedValue({ id: 'db-1', name: 'Updated' });

      const result = await updateDatabase('org-1', 'db-1', { name: 'Updated' });
      expect(result.name).toBe('Updated');
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(updateDatabase('org-1', 'db-999', { name: 'x' })).rejects.toThrow(
        'DATABASE_NOT_FOUND'
      );
    });
  });

  describe('deleteDatabase', () => {
    it('should delete an existing database', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.database.delete.mockResolvedValue({});

      await deleteDatabase('org-1', 'db-1');
      expect(mockPrisma.database.delete).toHaveBeenCalledWith({ where: { id: 'db-1' } });
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(deleteDatabase('org-1', 'db-999')).rejects.toThrow('DATABASE_NOT_FOUND');
    });
  });

  // ===========================================
  // PROPERTY MANAGEMENT
  // ===========================================

  describe('createProperty', () => {
    it('should create a new property at the next position', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.aggregate.mockResolvedValue({ _max: { position: 1 } });
      mockPrisma.databaseProperty.create.mockResolvedValue({
        id: 'prop-2',
        name: 'Status',
        type: 'SELECT',
        position: 2,
      });

      const result = await createProperty('org-1', 'db-1', {
        name: 'Status',
        type: 'SELECT' as const,
      });
      expect(result.position).toBe(2);
      expect(result.type).toBe('SELECT');
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(
        createProperty('org-1', 'db-999', { name: 'X', type: 'TEXT' as const })
      ).rejects.toThrow('DATABASE_NOT_FOUND');
    });
  });

  describe('updateProperty', () => {
    it('should update property name and type', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'prop-1' });
      mockPrisma.databaseProperty.update.mockResolvedValue({
        id: 'prop-1',
        name: 'Renamed',
        type: 'NUMBER',
      });

      const result = await updateProperty('org-1', 'db-1', 'prop-1', {
        name: 'Renamed',
        type: 'NUMBER' as const,
      });
      expect(result.name).toBe('Renamed');
    });

    it('refuses a bad completion config on a RECURRENCE property', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'rec', type: 'RECURRENCE' });
      mockRecurrence.validateCompletionConfig.mockRejectedValueOnce(
        new Error('INVALID_PROPERTY_CONFIG')
      );

      await expect(
        updateProperty('org-1', 'db-1', 'rec', { config: { completionPropertyId: 'title' } })
      ).rejects.toThrow('INVALID_PROPERTY_CONFIG');
      expect(mockRecurrence.validateCompletionConfig).toHaveBeenCalledWith('db-1', {
        completionPropertyId: 'title',
      });
      expect(mockPrisma.databaseProperty.update).not.toHaveBeenCalled();
    });

    it('does not check completion config on other property types', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'p', type: 'SELECT' });
      mockPrisma.databaseProperty.update.mockResolvedValue({ id: 'p' });

      await updateProperty('org-1', 'db-1', 'p', { config: { options: [] } });
      expect(mockRecurrence.validateCompletionConfig).not.toHaveBeenCalled();
    });

    it('should throw PROPERTY_NOT_FOUND when property does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue(null);

      await expect(updateProperty('org-1', 'db-1', 'prop-999', { name: 'X' })).rejects.toThrow(
        'PROPERTY_NOT_FOUND'
      );
    });
  });

  describe('deleteProperty', () => {
    it('should delete a property and strip its key from row cells', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'prop-2', position: 1 });

      const mockRows = [
        { id: 'row-1', cells: { 'prop-1': 'Title', 'prop-2': 'remove me' } },
        { id: 'row-2', cells: { 'prop-1': 'Title2' } },
      ];

      mockPrisma.$transaction.mockImplementation(
        async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
          return fn(mockPrisma as unknown as typeof mockPrisma);
        }
      );
      mockPrisma.databaseRow.findMany.mockResolvedValue(mockRows);
      mockPrisma.databaseRow.update.mockResolvedValue({});
      mockPrisma.databaseProperty.delete.mockResolvedValue({});

      await deleteProperty('org-1', 'db-1', 'prop-2');

      // Should update row-1 (has the key) but not row-2 (doesn't have the key)
      expect(mockPrisma.databaseRow.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.databaseRow.update).toHaveBeenCalledWith({
        where: { id: 'row-1' },
        data: { cells: { 'prop-1': 'Title' } },
      });
    });

    it('should throw CANNOT_DELETE_TITLE_PROPERTY when deleting position 0', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'prop-1', position: 0 });

      await expect(deleteProperty('org-1', 'db-1', 'prop-1')).rejects.toThrow(
        'CANNOT_DELETE_TITLE_PROPERTY'
      );
    });

    it('should throw PROPERTY_NOT_FOUND when property does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findFirst.mockResolvedValue(null);

      await expect(deleteProperty('org-1', 'db-1', 'prop-999')).rejects.toThrow(
        'PROPERTY_NOT_FOUND'
      );
    });
  });

  describe('reorderProperties', () => {
    it('should update positions based on ordered IDs', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findMany.mockResolvedValue([{ id: 'prop-a' }, { id: 'prop-b' }]);
      mockPrisma.$transaction.mockResolvedValue([]);

      await reorderProperties('org-1', 'db-1', ['prop-b', 'prop-a']);

      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should throw PROPERTY_NOT_FOUND for unknown property ID', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseProperty.findMany.mockResolvedValue([{ id: 'prop-a' }]);

      await expect(reorderProperties('org-1', 'db-1', ['prop-a', 'prop-unknown'])).rejects.toThrow(
        'PROPERTY_NOT_FOUND'
      );
    });
  });

  // ===========================================
  // ROW CRUD
  // ===========================================

  describe('createRow', () => {
    it('should create a row at the next position', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.aggregate.mockResolvedValue({ _max: { position: 2 } });
      mockPrisma.databaseRow.create.mockResolvedValue({
        id: 'row-1',
        position: 3,
        cells: { 'prop-1': 'Hello' },
      });

      const result = await createRow('org-1', 'db-1', 'user-1', {
        cells: { 'prop-1': 'Hello' },
      });
      expect(result.status).toBe(201);
      expect((result.body as { row: { position: number } }).row.position).toBe(3);
    });

    it('should create a row with empty cells if none provided', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.aggregate.mockResolvedValue({ _max: { position: null } });
      mockPrisma.databaseRow.create.mockResolvedValue({
        id: 'row-1',
        position: 0,
        cells: {},
      });

      const result = await createRow('org-1', 'db-1', 'user-1', {});
      expect((result.body as { row: { cells: unknown } }).row.cells).toEqual({});
    });

    it('uses the client-made row id', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.aggregate.mockResolvedValue({ _max: { position: null } });
      mockPrisma.databaseRow.create.mockResolvedValue({ id: 'client-row-0000001' });

      await createRow('org-1', 'db-1', 'user-1', { id: 'client-row-0000001' });

      expect(mockPrisma.databaseRow.create.mock.calls[0]![0].data.id).toBe('client-row-0000001');
    });

    it('refuses a client row id that is already in use', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.aggregate.mockResolvedValue({ _max: { position: null } });
      mockPrisma.databaseRow.create.mockRejectedValue(prismaError('P2002'));

      await expect(
        createRow('org-1', 'db-1', 'user-1', { id: 'row-of-another-db-1' })
      ).rejects.toThrow('ROW_ID_TAKEN');
    });

    describe('with an Idempotency-Key', () => {
      const key = 'offline-key-0001';
      const created = { id: 'client-row-0000001', position: 0, cells: { t: 'A' } };

      beforeEach(() => {
        mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
        mockPrisma.databaseRow.aggregate.mockResolvedValue({ _max: { position: null } });
      });

      it('creates the row and stores the response in the same transaction', async () => {
        mockPrisma.idempotencyKey.create.mockResolvedValue({});
        mockPrisma.databaseRow.create.mockResolvedValue(created);

        const result = await createRow(
          'org-1',
          'db-1',
          'user-1',
          { id: created.id, cells: created.cells },
          key
        );

        expect(result).toEqual({ status: 201, body: { row: created } });
        expect(mockPrisma.idempotencyKey.create.mock.calls[0]![0].data).toMatchObject({
          organizationId: 'org-1',
          scope: 'row-create:db-1:user-1',
          key,
        });
        expect(mockPrisma.idempotencyKey.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: 'succeeded', responseStatus: 201 }),
          })
        );
      });

      it('replays a retried create and makes no second row', async () => {
        mockPrisma.idempotencyKey.create.mockRejectedValue(prismaError('P2002'));
        const input = { id: created.id, cells: created.cells };
        const { createHash } = await import('node:crypto');
        const requestHash = createHash('sha256')
          .update(JSON.stringify(input))
          .update('\0')
          .digest('hex');
        mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
          requestHash,
          status: 'succeeded',
          responseStatus: 201,
          responseBody: { row: created },
        });

        const result = await createRow('org-1', 'db-1', 'user-1', input, key);

        expect(result).toEqual({ status: 201, body: { row: created } });
        expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
      });

      it('refuses the same key with a different body', async () => {
        mockPrisma.idempotencyKey.create.mockRejectedValue(prismaError('P2002'));
        mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
          requestHash: 'another-request',
          status: 'succeeded',
          responseStatus: 201,
          responseBody: {},
        });

        await expect(createRow('org-1', 'db-1', 'user-1', { cells: {} }, key)).rejects.toThrow(
          'IDEMPOTENCY_KEY_REUSED'
        );
        expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
      });

      it('releases the key when the create fails, so a retry can run', async () => {
        mockPrisma.idempotencyKey.create.mockResolvedValue({});
        mockPrisma.databaseRow.create.mockRejectedValue(new Error('db down'));
        mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });

        await expect(createRow('org-1', 'db-1', 'user-1', {}, key)).rejects.toThrow('db down');
        expect(mockPrisma.idempotencyKey.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({ key, status: 'in_progress' }),
          data: { status: 'failed' },
        });
      });
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(createRow('org-1', 'db-999', 'user-1', {})).rejects.toThrow(
        'DATABASE_NOT_FOUND'
      );
    });
  });

  describe('getRow', () => {
    it('should return an existing row', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue({ id: 'row-1', cells: {} });

      const result = await getRow('org-1', 'db-1', 'row-1');
      expect(result.id).toBe('row-1');
    });

    it('should throw ROW_NOT_FOUND when row does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue(null);

      await expect(getRow('org-1', 'db-1', 'row-999')).rejects.toThrow('ROW_NOT_FOUND');
    });
  });

  describe('bulkUpdateRows', () => {
    const r1 = { id: 'r1', databaseId: 'db-1', cells: { start: '2026-11-01', title: 'A' } };
    const r2 = { id: 'r2', databaseId: 'db-1', cells: { start: '2026-11-02', title: 'B' } };

    beforeEach(() => {
      mockRecurrence.handleRowCompletion.mockReset();
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findMany.mockResolvedValue([r2, r1]);
      mockPrisma.databaseRow.update.mockImplementation(
        (args: { where: { id: string }; data: { cells: unknown } }) => ({
          id: args.where.id,
          cells: args.data.cells,
        })
      );
      mockPrisma.$transaction.mockImplementation((ops: unknown[]) => Promise.all(ops));
    });

    it('merges each row and writes them in one transaction, in input order', async () => {
      const result = await bulkUpdateRows('org-1', 'db-1', [
        { rowId: 'r1', cells: { start: '2026-11-05' } },
        { rowId: 'r2', cells: { start: '2026-11-06' } },
      ]);

      expect(mockPrisma.database.findFirst).toHaveBeenCalledWith({
        where: { id: 'db-1', organizationId: 'org-1' },
      });
      expect(mockPrisma.databaseRow.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['r1', 'r2'] }, databaseId: 'db-1' },
      });
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.databaseRow.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'r1' },
        data: { cells: { start: '2026-11-05', title: 'A' } },
      });
      expect(result.map((r) => r.id)).toEqual(['r1', 'r2']);
      expect(result[1]!.cells).toEqual({ start: '2026-11-06', title: 'B' });
    });

    it('refuses a database of another organisation and writes nothing', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);

      await expect(bulkUpdateRows('org-1', 'db-x', [{ rowId: 'r1', cells: {} }])).rejects.toThrow(
        'DATABASE_NOT_FOUND'
      );
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('refuses the whole batch when one row is not in the database', async () => {
      mockPrisma.databaseRow.findMany.mockResolvedValue([r1]);

      await expect(
        bulkUpdateRows('org-1', 'db-1', [
          { rowId: 'r1', cells: { start: '2026-11-05' } },
          { rowId: 'r-other', cells: { start: '2026-11-06' } },
        ])
      ).rejects.toThrow('ROW_NOT_FOUND');
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.databaseRow.update).not.toHaveBeenCalled();
    });

    it('runs no completion check when the transaction fails', async () => {
      mockPrisma.$transaction.mockRejectedValue(new Error('deadlock'));

      await expect(
        bulkUpdateRows('org-1', 'db-1', [{ rowId: 'r1', cells: { start: '2026-11-05' } }])
      ).rejects.toThrow('deadlock');
      expect(mockRecurrence.handleRowCompletion).not.toHaveBeenCalled();
    });

    it('runs the completion check once per changed row after the commit', async () => {
      await bulkUpdateRows('org-1', 'db-1', [
        { rowId: 'r1', cells: { start: '2026-11-05' } },
        { rowId: 'r2', cells: { start: '2026-11-02' } },
      ]);

      // r2 did not change, so only r1 is checked
      expect(mockRecurrence.handleRowCompletion).toHaveBeenCalledTimes(1);
      expect(mockRecurrence.handleRowCompletion).toHaveBeenCalledWith(r1, r1.cells, {
        start: '2026-11-05',
        title: 'A',
      });
    });

    it('refuses an empty batch as a programmer error', async () => {
      await expect(bulkUpdateRows('org-1', 'db-1', [])).rejects.toThrow();
      expect(mockPrisma.database.findFirst).not.toHaveBeenCalled();
    });

    it('refuses duplicate row ids as a programmer error', async () => {
      await expect(
        bulkUpdateRows('org-1', 'db-1', [
          { rowId: 'r1', cells: {} },
          { rowId: 'r1', cells: {} },
        ])
      ).rejects.toThrow('duplicate rowId');
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('updateRow', () => {
    it('should merge new cells over existing cells', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue({
        id: 'row-1',
        cells: { 'prop-1': 'Old Title', 'prop-2': 'Keep' },
      });
      mockPrisma.databaseRow.update.mockResolvedValue({
        id: 'row-1',
        cells: { 'prop-1': 'New Title', 'prop-2': 'Keep' },
      });

      const result = await updateRow('org-1', 'db-1', 'row-1', {
        cells: { 'prop-1': 'New Title' },
      });

      expect(mockPrisma.databaseRow.update).toHaveBeenCalledWith({
        where: { id: 'row-1', version: undefined },
        data: { cells: { 'prop-1': 'New Title', 'prop-2': 'Keep' } },
      });
      expect(result.row.cells).toEqual({ 'prop-1': 'New Title', 'prop-2': 'Keep' });
      expect(result.conflicts).toEqual([]);
    });

    it('passes the cells before and after to the completion check', async () => {
      const row = { id: 'row-1', databaseId: 'db-1', cells: { done: false, title: 'Bins' } };
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue(row);
      mockPrisma.databaseRow.update.mockResolvedValue({ ...row, cells: { done: true } });

      await updateRow('org-1', 'db-1', 'row-1', { cells: { done: true } });

      expect(mockRecurrence.handleRowCompletion).toHaveBeenCalledWith(
        row,
        { done: false, title: 'Bins' },
        { done: true, title: 'Bins' }
      );
    });

    it('returns the done row without its series after a completion copy', async () => {
      const row = {
        id: 'row-1',
        cells: { done: false },
        recurrenceRule: 'FREQ=DAILY',
        recurrenceStatus: 'ACTIVE',
        nextOccurrenceAt: null,
      };
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue(row);
      mockPrisma.databaseRow.update.mockResolvedValue({ ...row, cells: { done: true } });
      mockRecurrence.handleRowCompletion.mockResolvedValueOnce({ id: 'row-2' });

      const result = await updateRow('org-1', 'db-1', 'row-1', { cells: { done: true } });

      expect(result.row).toMatchObject({ recurrenceRule: null, recurrenceStatus: null });
    });

    it('keeps the saved cell when the completion copy fails', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue({ id: 'row-1', cells: { done: false } });
      mockPrisma.databaseRow.update.mockResolvedValue({ id: 'row-1', cells: { done: true } });
      mockRecurrence.handleRowCompletion.mockRejectedValueOnce(new Error('db down'));

      const result = await updateRow('org-1', 'db-1', 'row-1', { cells: { done: true } });

      expect(result.row.cells).toEqual({ done: true });
    });

    it('writes only on the version it read, and merges again after a race', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst
        .mockResolvedValueOnce({ id: 'row-1', version: 4, cells: { a: 1 } })
        .mockResolvedValueOnce({ id: 'row-1', version: 5, cells: { a: 1, b: 2 } });
      mockPrisma.databaseRow.update
        .mockRejectedValueOnce(prismaError('P2025'))
        .mockResolvedValueOnce({ id: 'row-1', version: 6, cells: { a: 9, b: 2 } });

      await updateRow('org-1', 'db-1', 'row-1', { cells: { a: 9 } });

      expect(mockPrisma.databaseRow.update).toHaveBeenLastCalledWith({
        where: { id: 'row-1', version: 5 },
        data: { cells: { a: 9, b: 2 } },
      });
    });

    it('gives up with ROW_BUSY when the row keeps changing', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue({ id: 'row-1', version: 1, cells: {} });
      mockPrisma.databaseRow.update.mockRejectedValue(prismaError('P2025'));

      await expect(updateRow('org-1', 'db-1', 'row-1', { cells: { a: 1 } })).rejects.toThrow(
        'ROW_BUSY'
      );
      expect(mockPrisma.databaseRow.update).toHaveBeenCalledTimes(3);
    });

    describe('conflict rule D2 (offline edits)', () => {
      function serverRow(version: number, cells: Record<string, unknown>) {
        mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
        mockPrisma.databaseRow.findFirst.mockResolvedValue({ id: 'row-1', version, cells });
        mockPrisma.databaseRow.update.mockImplementation(({ data }) =>
          Promise.resolve({ id: 'row-1', version: version + 1, cells: data.cells })
        );
      }

      it('reports no conflict when the row did not change since the base', async () => {
        serverRow(3, { status: 'Done' });
        const result = await updateRow('org-1', 'db-1', 'row-1', {
          cells: { status: 'Open' },
          baseVersion: 3,
          baseCells: { status: 'Done' },
        });
        expect(result.conflicts).toEqual([]);
      });

      it('lets the last write win and returns the overwritten value', async () => {
        // Client B changed status to "Blocked" while client A was offline
        serverRow(4, { status: 'Blocked' });
        const result = await updateRow('org-1', 'db-1', 'row-1', {
          cells: { status: 'Open' },
          baseVersion: 3,
          baseCells: { status: 'Done' },
        });
        expect(result.row.cells).toEqual({ status: 'Open' });
        expect(result.conflicts).toEqual([{ propertyId: 'status', overwritten: 'Blocked' }]);
      });

      it('finds the conflict from the values even when the version did not move', async () => {
        // A database without the version trigger keeps version 0
        serverRow(0, { status: 'Blocked' });
        const result = await updateRow('org-1', 'db-1', 'row-1', {
          cells: { status: 'Open' },
          baseVersion: 0,
          baseCells: { status: 'Done' },
        });
        expect(result.conflicts).toEqual([{ propertyId: 'status', overwritten: 'Blocked' }]);
      });

      it('reports no conflict when two clients changed different cells', async () => {
        serverRow(4, { status: 'Done', owner: 'Sam' });
        const result = await updateRow('org-1', 'db-1', 'row-1', {
          cells: { status: 'Open' },
          baseVersion: 3,
          baseCells: { status: 'Done' },
        });
        expect(result.row.cells).toEqual({ status: 'Open', owner: 'Sam' });
        expect(result.conflicts).toEqual([]);
      });

      it('reports no conflict when the server already has the new value', async () => {
        serverRow(4, { tags: ['a', 'b'] });
        const result = await updateRow('org-1', 'db-1', 'row-1', {
          cells: { tags: ['a', 'b'] },
          baseVersion: 3,
          baseCells: { tags: ['a'] },
        });
        expect(result.conflicts).toEqual([]);
      });

      it('treats a missing cell and a null base as the same value', async () => {
        serverRow(4, {});
        const result = await updateRow('org-1', 'db-1', 'row-1', {
          cells: { note: 'x' },
          baseVersion: 3,
          baseCells: { note: null },
        });
        expect(result.conflicts).toEqual([]);
      });
    });

    it('skips the completion check when no cell changed', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue({ id: 'row-1', cells: { done: true } });
      mockPrisma.databaseRow.update.mockResolvedValue({ id: 'row-1', cells: { done: true } });

      await updateRow('org-1', 'db-1', 'row-1', { cells: { done: true } });

      expect(mockRecurrence.handleRowCompletion).not.toHaveBeenCalled();
    });

    it('should throw ROW_NOT_FOUND when row does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue(null);

      await expect(updateRow('org-1', 'db-1', 'row-999', { cells: {} })).rejects.toThrow(
        'ROW_NOT_FOUND'
      );
    });
  });

  describe('deleteRow', () => {
    it('should delete an existing row', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue({ id: 'row-1' });
      mockPrisma.databaseRow.delete.mockResolvedValue({});

      await deleteRow('org-1', 'db-1', 'row-1');
      expect(mockPrisma.databaseRow.delete).toHaveBeenCalledWith({ where: { id: 'row-1' } });
    });

    it('should throw ROW_NOT_FOUND when row does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findFirst.mockResolvedValue(null);

      await expect(deleteRow('org-1', 'db-1', 'row-999')).rejects.toThrow('ROW_NOT_FOUND');
    });
  });

  describe('reorderRows', () => {
    it('should update row positions', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findMany.mockResolvedValue([{ id: 'row-a' }, { id: 'row-b' }]);
      mockPrisma.$transaction.mockResolvedValue([]);

      await reorderRows('org-1', 'db-1', ['row-b', 'row-a']);
      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should throw ROW_NOT_FOUND for unknown row ID', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.findMany.mockResolvedValue([{ id: 'row-a' }]);

      await expect(reorderRows('org-1', 'db-1', ['row-a', 'row-unknown'])).rejects.toThrow(
        'ROW_NOT_FOUND'
      );
    });
  });

  describe('bulkDeleteRows', () => {
    it('should delete multiple rows and return count', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseRow.deleteMany.mockResolvedValue({ count: 3 });

      const count = await bulkDeleteRows('org-1', 'db-1', ['row-1', 'row-2', 'row-3']);
      expect(count).toBe(3);
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(bulkDeleteRows('org-1', 'db-999', ['row-1'])).rejects.toThrow(
        'DATABASE_NOT_FOUND'
      );
    });
  });

  // ===========================================
  // VIEW MANAGEMENT
  // ===========================================

  describe('createView', () => {
    it('should create a view at the next position', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.aggregate.mockResolvedValue({ _max: { position: 0 } });
      mockPrisma.databaseView.create.mockResolvedValue({
        id: 'view-2',
        name: 'Kanban',
        type: 'KANBAN',
        position: 1,
      });

      const result = await createView('org-1', 'db-1', {
        name: 'Kanban',
        type: 'KANBAN' as const,
      });
      expect(result.position).toBe(1);
      expect(result.type).toBe('KANBAN');
    });

    it('should throw DATABASE_NOT_FOUND when database does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue(null);
      await expect(
        createView('org-1', 'db-999', { name: 'X', type: 'TABLE' as const })
      ).rejects.toThrow('DATABASE_NOT_FOUND');
    });
  });

  describe('updateView', () => {
    it('should update view name and config', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findFirst.mockResolvedValue({ id: 'view-1' });
      mockPrisma.databaseView.update.mockResolvedValue({
        id: 'view-1',
        name: 'Renamed',
        config: { sorts: [] },
      });

      const result = await updateView('org-1', 'db-1', 'view-1', {
        name: 'Renamed',
        config: { sorts: [] },
      });
      expect(result.name).toBe('Renamed');
    });

    it('should throw VIEW_NOT_FOUND when view does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findFirst.mockResolvedValue(null);

      await expect(updateView('org-1', 'db-1', 'view-999', { name: 'X' })).rejects.toThrow(
        'VIEW_NOT_FOUND'
      );
    });
  });

  describe('deleteView', () => {
    it('should delete a view when more than one exists', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findFirst.mockResolvedValue({ id: 'view-2' });
      mockPrisma.databaseView.count.mockResolvedValue(2);
      mockPrisma.databaseView.delete.mockResolvedValue({});

      await deleteView('org-1', 'db-1', 'view-2');
      expect(mockPrisma.databaseView.delete).toHaveBeenCalledWith({ where: { id: 'view-2' } });
    });

    it('should throw CANNOT_DELETE_LAST_VIEW when only one view exists', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findFirst.mockResolvedValue({ id: 'view-1' });
      mockPrisma.databaseView.count.mockResolvedValue(1);

      await expect(deleteView('org-1', 'db-1', 'view-1')).rejects.toThrow(
        'CANNOT_DELETE_LAST_VIEW'
      );
    });

    it('should throw VIEW_NOT_FOUND when view does not exist', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findFirst.mockResolvedValue(null);

      await expect(deleteView('org-1', 'db-1', 'view-999')).rejects.toThrow('VIEW_NOT_FOUND');
    });
  });

  describe('reorderViews', () => {
    it('should update view positions', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findMany.mockResolvedValue([{ id: 'view-a' }, { id: 'view-b' }]);
      mockPrisma.$transaction.mockResolvedValue([]);

      await reorderViews('org-1', 'db-1', ['view-b', 'view-a']);
      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should throw VIEW_NOT_FOUND for unknown view ID', async () => {
      mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
      mockPrisma.databaseView.findMany.mockResolvedValue([{ id: 'view-a' }]);

      await expect(reorderViews('org-1', 'db-1', ['view-a', 'view-unknown'])).rejects.toThrow(
        'VIEW_NOT_FOUND'
      );
    });
  });
});
