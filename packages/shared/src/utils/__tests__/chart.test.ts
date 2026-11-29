import { describe, it, expect } from 'vitest';
import type { DatabaseProperty, PropertyType } from '../../types/index.js';
import { aggregateChartRows, burndownSeries, toUtcDay, CHART_MAX_BURNDOWN_DAYS } from '../chart.js';
import { applyViewToRows } from '../database-view.js';
import { chartBlockConfigSchema } from '../../schemas/index.js';

function prop(id: string, type: PropertyType, config: Record<string, unknown> | null = null) {
  return { id, databaseId: 'db1', name: id, type, position: 0, config } satisfies DatabaseProperty;
}

let seq = 0;
function row(cells: Record<string, unknown>, createdAt = '2026-11-01T09:00:00.000Z') {
  seq += 1;
  return {
    id: `r${seq}`,
    position: seq,
    cells,
    createdAt,
    updatedAt: createdAt,
    createdById: 'u1',
  };
}

const status = prop('status', 'SELECT', {
  options: [{ label: 'To do' }, { label: 'Doing' }, { label: 'Done' }],
});
const points = prop('points', 'NUMBER');
const due = prop('due', 'DATE');
const done = prop('done', 'CHECKBOX');
const tags = prop('tags', 'MULTI_SELECT');
const title = prop('title', 'TEXT');

describe('aggregateChartRows', () => {
  const rows = [
    row({ status: 'Done', points: 3 }),
    row({ status: 'To do', points: 5 }),
    row({ status: 'Done', points: '2' }),
    row({ points: 8 }),
    row({ status: 'Doing', points: 'abc' }),
  ];

  it('counts rows per select option in option order, empty last', () => {
    const groups = aggregateChartRows(rows, {
      groupBy: status,
      aggregation: 'count',
      valueProperty: null,
      maxGroups: 50,
    });
    expect(groups.map((g) => [g.key, g.value])).toEqual([
      [{ kind: 'value', value: 'To do' }, 1],
      [{ kind: 'value', value: 'Doing' }, 1],
      [{ kind: 'value', value: 'Done' }, 2],
      [{ kind: 'empty' }, 1],
    ]);
  });

  it('sums and averages a number property, skipping non-numeric cells', () => {
    const sum = aggregateChartRows(rows, {
      groupBy: status,
      aggregation: 'sum',
      valueProperty: points,
      maxGroups: 50,
    });
    expect(sum.find((g) => g.key.kind === 'value' && g.key.value === 'Done')?.value).toBe(5);
    const avg = aggregateChartRows(rows, {
      groupBy: status,
      aggregation: 'avg',
      valueProperty: points,
      maxGroups: 50,
    });
    expect(avg.find((g) => g.key.kind === 'value' && g.key.value === 'Done')?.value).toBe(2.5);
    // "Doing" has no numeric value: average is 0, the row still counts.
    const doing = avg.find((g) => g.key.kind === 'value' && g.key.value === 'Doing');
    expect(doing).toMatchObject({ value: 0, rowCount: 1 });
  });

  it('returns one "all" group without a group-by property', () => {
    expect(
      aggregateChartRows(rows, {
        groupBy: null,
        aggregation: 'sum',
        valueProperty: points,
        maxGroups: 8,
      })
    ).toEqual([{ key: { kind: 'all' }, value: 18, rowCount: 5 }]);
  });

  it('groups checkboxes as checked then unchecked', () => {
    const groups = aggregateChartRows([row({ done: false }), row({ done: true }), row({})], {
      groupBy: done,
      aggregation: 'count',
      valueProperty: null,
      maxGroups: 8,
    });
    expect(groups).toEqual([
      { key: { kind: 'checked' }, value: 1, rowCount: 1 },
      { key: { kind: 'unchecked' }, value: 2, rowCount: 2 },
    ]);
  });

  it('counts a multi-select row once in each of its labels', () => {
    const groups = aggregateChartRows([row({ tags: ['a', 'b', 'a'] }), row({ tags: [] })], {
      groupBy: tags,
      aggregation: 'count',
      valueProperty: null,
      maxGroups: 8,
    });
    expect(groups.map((g) => [g.key, g.value])).toEqual([
      [{ kind: 'value', value: 'a' }, 1],
      [{ kind: 'value', value: 'b' }, 1],
      [{ kind: 'empty' }, 1],
    ]);
  });

  it('groups dates by UTC day in time order', () => {
    const groups = aggregateChartRows(
      [
        row({ due: '2026-11-03' }),
        row({ due: '2026-11-01T23:30:00.000Z' }),
        row({ due: 'not a date' }),
      ],
      { groupBy: due, aggregation: 'count', valueProperty: null, maxGroups: 8 }
    );
    expect(groups.map((g) => g.key)).toEqual([
      { kind: 'value', value: '2026-11-01' },
      { kind: 'value', value: '2026-11-03' },
      { kind: 'empty' },
    ]);
  });

  it('keeps first-seen order for text, so the view sort shows through', () => {
    const groups = aggregateChartRows([row({ title: 'zeta' }), row({ title: 'alpha' })], {
      groupBy: title,
      aggregation: 'count',
      valueProperty: null,
      maxGroups: 8,
    });
    expect(groups.map((g) => g.key)).toEqual([
      { kind: 'value', value: 'zeta' },
      { kind: 'value', value: 'alpha' },
    ]);
  });

  it('folds groups past the limit into "other" and keeps the totals', () => {
    const many = Array.from({ length: 12 }, (_, i) => row({ title: `t${i}`, points: 1 }));
    const groups = aggregateChartRows(many, {
      groupBy: title,
      aggregation: 'sum',
      valueProperty: points,
      maxGroups: 8,
    });
    expect(groups).toHaveLength(8);
    expect(groups[7]).toEqual({ key: { kind: 'other' }, value: 5, rowCount: 5 });
    expect(groups.reduce((s, g) => s + g.value, 0)).toBe(12);
  });

  it('folds the smallest groups, so a big group is never hidden in "other"', () => {
    const rowsBySize = [
      ...Array.from({ length: 1 }, () => row({ title: 'small-a' })),
      ...Array.from({ length: 9 }, () => row({ title: 'big' })),
      ...Array.from({ length: 1 }, () => row({ title: 'small-b' })),
      ...Array.from({ length: 5 }, () => row({ title: 'mid' })),
    ];
    const groups = aggregateChartRows(rowsBySize, {
      groupBy: title,
      aggregation: 'count',
      valueProperty: null,
      maxGroups: 3,
    });
    expect(groups.map((g) => [g.key, g.value])).toEqual([
      [{ kind: 'value', value: 'big' }, 9],
      [{ kind: 'value', value: 'mid' }, 5],
      [{ kind: 'other' }, 2],
    ]);
  });

  it('rejects sum or avg without a NUMBER value property', () => {
    expect(() =>
      aggregateChartRows(rows, {
        groupBy: status,
        aggregation: 'sum',
        valueProperty: null,
        maxGroups: 8,
      })
    ).toThrow(/needs a value property/);
    expect(() =>
      aggregateChartRows(rows, {
        groupBy: status,
        aggregation: 'avg',
        valueProperty: title,
        maxGroups: 8,
      })
    ).toThrow(/needs a NUMBER property/);
  });

  it('rejects a non-positive group limit', () => {
    expect(() =>
      aggregateChartRows(rows, {
        groupBy: status,
        aggregation: 'count',
        valueProperty: null,
        maxGroups: 0,
      })
    ).toThrow(RangeError);
  });
});

describe('burndownSeries', () => {
  it('counts open rows per day, closing each on its date', () => {
    const rows = [
      row({ due: '2026-11-02' }, '2026-11-01T10:00:00.000Z'),
      row({ due: '2026-11-03' }, '2026-11-01T10:00:00.000Z'),
      row({}, '2026-11-02T10:00:00.000Z'),
    ];
    expect(burndownSeries(rows, due, '2026-11-04')).toEqual([
      { day: '2026-11-01', remaining: 2 },
      { day: '2026-11-02', remaining: 2 },
      { day: '2026-11-03', remaining: 1 },
      { day: '2026-11-04', remaining: 1 },
    ]);
  });

  it('returns no points for no rows', () => {
    expect(burndownSeries([], due, '2026-11-04')).toEqual([]);
  });

  it('keeps only the latest days when the range is very long', () => {
    const series = burndownSeries([row({}, '2020-01-01T00:00:00.000Z')], due, '2026-11-04');
    expect(series).toHaveLength(CHART_MAX_BURNDOWN_DAYS);
    expect(series.at(-1)?.day).toBe('2026-11-04');
  });

  it('rejects a non-date property and a bad today value', () => {
    expect(() => burndownSeries([], title, '2026-11-04')).toThrow(/needs a date property/);
    expect(() => burndownSeries([], due, '04/11/2026')).toThrow(RangeError);
  });
});

describe('toUtcDay', () => {
  it('keeps plain days and converts timestamps to the UTC day', () => {
    expect(toUtcDay('2026-11-29')).toBe('2026-11-29');
    expect(toUtcDay('2026-11-29T23:59:00-02:00')).toBe('2026-11-30');
    expect(toUtcDay('')).toBeNull();
    expect(toUtcDay(42)).toBeNull();
  });
});

describe('applyViewToRows', () => {
  const rows = [row({ s: 'b', n: 2 }), row({ s: 'a', n: 1 }), row({ s: 'c', n: 3 })];

  it('orders by position without a config', () => {
    expect(applyViewToRows([...rows].reverse(), null).map((r) => r.cells.s)).toEqual([
      'b',
      'a',
      'c',
    ]);
  });

  it('applies filters, then sorts', () => {
    const result = applyViewToRows(rows, {
      filters: [{ propertyId: 'n', operator: 'gt', value: 1 }],
      sorts: [{ propertyId: 's', direction: 'desc' }],
    });
    expect(result.map((r) => r.cells.s)).toEqual(['c', 'b']);
  });

  it('does not change the input array', () => {
    const copy = [...rows];
    applyViewToRows(rows, { sorts: [{ propertyId: 's', direction: 'asc' }] });
    expect(rows).toEqual(copy);
  });
});

describe('chartBlockConfigSchema', () => {
  const valid = {
    databaseId: 'db1',
    viewId: 'v1',
    chartType: 'bar',
    groupByPropertyId: 'status',
    aggregation: 'count',
    valuePropertyId: null,
    datePropertyId: null,
  };

  it('accepts a valid config', () => {
    expect(chartBlockConfigSchema.safeParse(valid).success).toBe(true);
  });

  it('rejects unknown chart types, aggregations and oversized ids', () => {
    expect(chartBlockConfigSchema.safeParse({ ...valid, chartType: 'radar' }).success).toBe(false);
    expect(chartBlockConfigSchema.safeParse({ ...valid, aggregation: 'max' }).success).toBe(false);
    expect(chartBlockConfigSchema.safeParse({ ...valid, viewId: 'x'.repeat(101) }).success).toBe(
      false
    );
    expect(chartBlockConfigSchema.safeParse({ ...valid, databaseId: 7 }).success).toBe(false);
  });
});
