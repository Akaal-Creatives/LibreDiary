import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma } = vi.hoisted(() => {
  const mockPrisma = {
    database: { findFirst: vi.fn() },
    databaseProperty: { findFirst: vi.fn(), findMany: vi.fn() },
    databaseRow: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      aggregate: vi.fn(),
    },
    $transaction: vi.fn(),
  };
  return { mockPrisma };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../notifications/notifications.service.js', () => ({
  createNotification: vi.fn(),
}));
vi.mock('../../notifications/notifications.prefs.service.js', () => ({
  shouldSendEmail: vi.fn().mockResolvedValue(false),
}));

import {
  createNextOccurrence,
  completeOccurrence,
  handleRowCompletion,
  setRecurrenceRule,
  skipOccurrence,
  validateCompletionConfig,
  getCompletionTrigger,
} from '../recurrence.service.js';
import { computeNextOccurrence } from '@librediary/shared/utils';

const DUE = new Date('2026-11-30T09:00:00.000Z'); // a Monday

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    databaseId: 'db-1',
    position: 0,
    cells: { title: 'Water plants', done: false },
    createdById: 'user-1',
    recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
    recurrenceStatus: 'ACTIVE',
    nextOccurrenceAt: DUE,
    recurrenceParentId: null,
    ...overrides,
  };
}

const recurrenceProp = (config: Record<string, unknown> | null) => ({
  id: 'prop-rec',
  databaseId: 'db-1',
  type: 'RECURRENCE',
  position: 2,
  config,
});

/** Database repeats on completion through the CHECKBOX property "done". */
function useCheckboxCompletion() {
  mockPrisma.databaseProperty.findMany.mockResolvedValue([
    recurrenceProp({ completionPropertyId: 'done' }),
  ]);
  mockPrisma.databaseProperty.findFirst.mockResolvedValue({
    id: 'done',
    databaseId: 'db-1',
    type: 'CHECKBOX',
    config: null,
  });
}

function useTimerRecurrence() {
  mockPrisma.databaseProperty.findMany.mockResolvedValue([recurrenceProp(null)]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.$transaction.mockImplementation((fn: (tx: typeof mockPrisma) => unknown) =>
    fn(mockPrisma)
  );
  mockPrisma.databaseRow.aggregate.mockResolvedValue({ _max: { position: 4 } });
  mockPrisma.databaseRow.create.mockImplementation(({ data }: { data: object }) => ({
    id: 'row-new',
    ...data,
  }));
});

describe('createNextOccurrence (timer)', () => {
  beforeEach(() => useTimerRecurrence());

  it('creates one plain copy and moves the template to the next day', async () => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row());
    mockPrisma.databaseRow.updateMany.mockResolvedValue({ count: 1 });

    const created = await createNextOccurrence('row-1');

    expect(created).not.toBeNull();
    expect(mockPrisma.databaseRow.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', recurrenceStatus: 'ACTIVE', nextOccurrenceAt: DUE },
      data: { nextOccurrenceAt: new Date('2026-12-02T09:00:00.000Z') },
    });
    const data = mockPrisma.databaseRow.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ position: 5, recurrenceParentId: 'row-1' });
    // The copy must not be a second template, or every copy would copy itself
    expect(data.recurrenceRule).toBeUndefined();
    expect(data.recurrenceStatus).toBeUndefined();
    expect(data.nextOccurrenceAt).toBeUndefined();
  });

  it('creates nothing when another run already claimed the due row', async () => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row());
    mockPrisma.databaseRow.updateMany.mockResolvedValue({ count: 0 });

    expect(await createNextOccurrence('row-1')).toBeNull();
    expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
  });

  it.each([
    ['paused', { recurrenceStatus: 'PAUSED' }],
    ['no rule', { recurrenceRule: null }],
    ['no due date', { nextOccurrenceAt: null }],
  ])('ignores a row with %s', async (_name, overrides) => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row(overrides));
    expect(await createNextOccurrence('row-1')).toBeNull();
    expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
  });

  it('a Mon/Wed/Fri series makes rows only on those days', async () => {
    // Run the scheduler for two weeks: every run takes the template's due date
    let template = row();
    const createdOn: Date[] = [];
    mockPrisma.databaseRow.findUnique.mockImplementation(() => template);
    mockPrisma.databaseRow.updateMany.mockImplementation(
      ({ data }: { data: { nextOccurrenceAt: Date } }) => {
        createdOn.push(template.nextOccurrenceAt as Date);
        template = row({ nextOccurrenceAt: data.nextOccurrenceAt });
        return { count: 1 };
      }
    );

    for (let i = 0; i < 6; i++) await createNextOccurrence('row-1');

    expect(createdOn.map((d) => d.getUTCDay())).toEqual([1, 3, 5, 1, 3, 5]);
    expect(mockPrisma.databaseRow.create).toHaveBeenCalledTimes(6);
  });

  it('stops the timer when the database repeats on completion', async () => {
    useCheckboxCompletion();
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row());
    mockPrisma.databaseRow.updateMany.mockResolvedValue({ count: 1 });

    expect(await createNextOccurrence('row-1')).toBeNull();
    expect(mockPrisma.databaseRow.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', nextOccurrenceAt: DUE },
      data: { nextOccurrenceAt: null },
    });
    expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
  });
});

describe('completion', () => {
  beforeEach(() => useCheckboxCompletion());

  it('creates exactly one next row when the box is ticked', async () => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row({ cells: { done: true } }));
    mockPrisma.databaseRow.updateMany.mockResolvedValueOnce({ count: 1 });

    const created = await handleRowCompletion(row(), { done: false }, { done: true });

    expect(created).not.toBeNull();
    expect(mockPrisma.databaseRow.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.databaseRow.create.mock.calls[0]![0].data).toMatchObject({
      cells: { done: false },
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
      recurrenceStatus: 'ACTIVE',
      nextOccurrenceAt: null,
      recurrenceParentId: 'row-1',
    });
    // The done row hands the series over
    expect(mockPrisma.databaseRow.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'row-1',
        recurrenceStatus: 'ACTIVE',
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
      },
      data: { recurrenceRule: null, recurrenceStatus: null, nextOccurrenceAt: null },
    });
  });

  it('fires once only: untick and tick again creates nothing more', async () => {
    mockPrisma.databaseRow.findUnique
      .mockResolvedValueOnce(row({ cells: { done: true } }))
      // After the hand-over the row is plain
      .mockResolvedValue(row({ recurrenceRule: null, recurrenceStatus: null }));
    mockPrisma.databaseRow.updateMany.mockResolvedValue({ count: 1 });

    await handleRowCompletion(row(), { done: false }, { done: true });
    const plain = row({ recurrenceRule: null, recurrenceStatus: null });
    await handleRowCompletion(plain, { done: true }, { done: false });
    await handleRowCompletion(plain, { done: false }, { done: true });

    expect(mockPrisma.databaseRow.create).toHaveBeenCalledTimes(1);
  });

  it('two saves at once create one row: the second claim fails', async () => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row({ cells: { done: true } }));
    mockPrisma.databaseRow.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const results = await Promise.all([
      handleRowCompletion(row(), { done: false }, { done: true }),
      handleRowCompletion(row(), { done: false }, { done: true }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(mockPrisma.databaseRow.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the row was already done', { done: true }, { done: true, title: 'x' }],
    ['the box is unticked', { done: true }, { done: false }],
    ['another cell changed', { done: false }, { done: false, title: 'x' }],
  ])('does nothing when %s', async (_name, before, after) => {
    expect(await handleRowCompletion(row(), before, after)).toBeNull();
    expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
  });

  it('does nothing for a paused row', async () => {
    const paused = row({ recurrenceStatus: 'PAUSED' });
    expect(await handleRowCompletion(paused, { done: false }, { done: true })).toBeNull();
    expect(mockPrisma.databaseProperty.findMany).not.toHaveBeenCalled();
  });

  it('does nothing in a timer database', async () => {
    useTimerRecurrence();
    expect(await handleRowCompletion(row(), { done: false }, { done: true })).toBeNull();
    expect(mockPrisma.databaseRow.create).not.toHaveBeenCalled();
  });

  it('uses the done option of a SELECT and clears it on the new row', async () => {
    mockPrisma.databaseProperty.findMany.mockResolvedValue([
      recurrenceProp({ completionPropertyId: 'status', completionValue: 'Done' }),
    ]);
    mockPrisma.databaseProperty.findFirst.mockResolvedValue({
      id: 'status',
      databaseId: 'db-1',
      type: 'SELECT',
      config: { options: [{ label: 'To do' }, { label: 'Done' }] },
    });
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row({ cells: { status: 'Done' } }));
    mockPrisma.databaseRow.updateMany.mockResolvedValue({ count: 1 });

    expect(await handleRowCompletion(row(), { status: 'To do' }, { status: 'Doing' })).toBeNull();
    expect(
      await handleRowCompletion(row(), { status: 'To do' }, { status: 'Done' })
    ).not.toBeNull();
    expect(mockPrisma.databaseRow.create.mock.calls[0]![0].data.cells).toEqual({ status: null });
  });

  it('completeOccurrence ignores a row that is no longer in a series', async () => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue(row({ recurrenceStatus: null }));
    const trigger = { propertyId: 'done', kind: 'CHECKBOX' as const, doneValue: true as const };
    expect(await completeOccurrence('row-1', trigger)).toBeNull();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('getCompletionTrigger', () => {
  it('is off when the completion property was deleted', async () => {
    mockPrisma.databaseProperty.findMany.mockResolvedValue([
      recurrenceProp({ completionPropertyId: 'gone' }),
    ]);
    mockPrisma.databaseProperty.findFirst.mockResolvedValue(null);
    expect(await getCompletionTrigger('db-1')).toBeNull();
  });

  it('is off when the completion property became TEXT', async () => {
    mockPrisma.databaseProperty.findMany.mockResolvedValue([
      recurrenceProp({ completionPropertyId: 'done' }),
    ]);
    mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'done', type: 'TEXT' });
    expect(await getCompletionTrigger('db-1')).toBeNull();
  });
});

describe('validateCompletionConfig', () => {
  it('accepts no completion config and a CHECKBOX target', async () => {
    await expect(validateCompletionConfig('db-1', { defaultRule: 'FREQ=DAILY' })).resolves.toBe(
      undefined
    );
    mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'done', type: 'CHECKBOX' });
    await expect(
      validateCompletionConfig('db-1', { completionPropertyId: 'done' })
    ).resolves.toBeUndefined();
  });

  it.each([
    ['a missing property', null, {}],
    ['a TEXT property', { type: 'TEXT', config: null }, {}],
    [
      'a SELECT without a done value',
      { type: 'SELECT', config: { options: [{ label: 'Done' }] } },
      {},
    ],
    [
      'a SELECT with an unknown done value',
      { type: 'SELECT', config: { options: [{ label: 'Done' }] } },
      { completionValue: 'Finished' },
    ],
  ])('refuses %s', async (_name, target, extra) => {
    mockPrisma.databaseProperty.findFirst.mockResolvedValue(target);
    await expect(
      validateCompletionConfig('db-1', { completionPropertyId: 'p', ...extra })
    ).rejects.toThrow('INVALID_PROPERTY_CONFIG');
  });

  it('looks for the target in the same database only', async () => {
    mockPrisma.databaseProperty.findFirst.mockResolvedValue({ id: 'done', type: 'CHECKBOX' });
    await validateCompletionConfig('db-1', { completionPropertyId: 'done' });
    expect(mockPrisma.databaseProperty.findFirst).toHaveBeenCalledWith({
      where: { id: 'done', databaseId: 'db-1' },
    });
  });
});

describe('setRecurrenceRule', () => {
  beforeEach(() => {
    mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
    mockPrisma.databaseRow.findFirst.mockResolvedValue(row({ recurrenceRule: null }));
    mockPrisma.databaseRow.update.mockImplementation(({ data }: { data: object }) => data);
  });

  it('stores the canonical rule and the first due date', async () => {
    useTimerRecurrence();
    const result = (await setRecurrenceRule(
      'org-1',
      'db-1',
      'row-1',
      { recurrenceRule: 'freq=weekly;byday=fr,mo,we' },
      'user-1'
    )) as unknown as { recurrenceRule: string; nextOccurrenceAt: Date };

    expect(result.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE,FR');
    expect([1, 3, 5]).toContain(result.nextOccurrenceAt.getUTCDay());
    expect(result.nextOccurrenceAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('stores no due date in a database that repeats on completion', async () => {
    useCheckboxCompletion();
    const result = (await setRecurrenceRule(
      'org-1',
      'db-1',
      'row-1',
      { recurrenceRule: 'FREQ=DAILY' },
      'user-1'
    )) as unknown as { nextOccurrenceAt: Date | null };
    expect(result.nextOccurrenceAt).toBeNull();
  });

  it.each(['FREQ=WEEKLY;BYDAY=XX', 'FREQ=MONTHLY;BYMONTHDAY=32', 'FREQ=DAILY;COUNT=2'])(
    'refuses %s',
    async (rule) => {
      useTimerRecurrence();
      await expect(
        setRecurrenceRule('org-1', 'db-1', 'row-1', { recurrenceRule: rule }, 'user-1')
      ).rejects.toThrow('INVALID_RECURRENCE_RULE');
      expect(mockPrisma.databaseRow.update).not.toHaveBeenCalled();
    }
  );
});

describe('skipOccurrence', () => {
  beforeEach(() => {
    mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1' });
    mockPrisma.databaseRow.findFirst.mockResolvedValue(row());
    mockPrisma.databaseRow.update.mockImplementation(({ data }: { data: object }) => data);
  });

  it('moves the due date to the next matching day', async () => {
    useTimerRecurrence();
    await skipOccurrence('org-1', 'db-1', 'row-1', 'user-1');
    expect(mockPrisma.databaseRow.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { nextOccurrenceAt: computeNextOccurrence('FREQ=WEEKLY;BYDAY=MO,WE,FR', DUE) },
    });
  });

  it('is refused in a database that repeats on completion', async () => {
    useCheckboxCompletion();
    await expect(skipOccurrence('org-1', 'db-1', 'row-1', 'user-1')).rejects.toThrow(
      'RECURRENCE_ON_COMPLETION'
    );
    expect(mockPrisma.databaseRow.update).not.toHaveBeenCalled();
  });
});
