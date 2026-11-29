import { describe, it, expect } from 'vitest';
import type { ChartBlockConfig, DatabaseWithRelations } from '@librediary/shared';
import { buildChartSeries, chartConfigProblem, resolveChartProperties } from '../chartSeries';

const base = { databaseId: 'db1', position: 0 };
const db = {
  id: 'db1',
  name: 'Tasks',
  properties: [
    { ...base, id: 'status', name: 'Status', type: 'SELECT', config: null },
    { ...base, id: 'points', name: 'Points', type: 'NUMBER', config: null },
    { ...base, id: 'done', name: 'Done on', type: 'DATE', config: null },
  ],
  views: [],
  rows: [],
} as unknown as DatabaseWithRelations;

function config(overrides: Partial<ChartBlockConfig> = {}): ChartBlockConfig {
  return {
    databaseId: 'db1',
    viewId: 'v1',
    chartType: 'bar',
    groupByPropertyId: 'status',
    aggregation: 'count',
    valuePropertyId: null,
    datePropertyId: null,
    ...overrides,
  };
}

function row(cells: Record<string, unknown>, createdAt = '2026-11-01T09:00:00.000Z') {
  return {
    id: Math.random().toString(36),
    databaseId: 'db1',
    position: 0,
    cells,
    createdById: 'u1',
    createdAt,
    updatedAt: createdAt,
    recurrenceRule: null,
    recurrenceStatus: null,
    nextOccurrenceAt: null,
    recurrenceParentId: null,
  };
}

const ctx = {
  t: (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  locale: 'en-GB',
  personName: () => null,
};

describe('chartConfigProblem', () => {
  const check = (c: ChartBlockConfig) => chartConfigProblem(c, resolveChartProperties(db, c));

  it('accepts a valid grouped count', () => {
    expect(check(config())).toBeNull();
  });

  it('flags a deleted group-by property', () => {
    expect(check(config({ groupByPropertyId: 'gone' }))).toBe('chartBlock.problemGroupBy');
  });

  it('flags sum or average without a number property', () => {
    expect(check(config({ aggregation: 'sum', valuePropertyId: 'status' }))).toBe(
      'chartBlock.problemValueProperty'
    );
    expect(check(config({ aggregation: 'avg', valuePropertyId: null }))).toBe(
      'chartBlock.problemValueProperty'
    );
  });

  it('flags a burndown without a date property', () => {
    expect(check(config({ chartType: 'burndown', datePropertyId: 'points' }))).toBe(
      'chartBlock.problemDateProperty'
    );
    expect(check(config({ chartType: 'burndown', datePropertyId: 'done' }))).toBeNull();
  });
});

describe('buildChartSeries', () => {
  const rows = [row({ status: 'Done', points: 2 }), row({ status: 'Done', points: 3.333 })];

  it('labels a sum series with the property name and rounds to 2 places', () => {
    const c = config({ aggregation: 'sum', valuePropertyId: 'points' });
    const data = buildChartSeries(rows, c, resolveChartProperties(db, c), ctx, '2026-11-29');
    expect(data).toEqual({
      labels: ['Done'],
      values: [5.33],
      seriesName: 'chartBlock.seriesSum:{"property":"Points"}',
    });
  });

  it('builds a burndown with formatted days', () => {
    const c = config({ chartType: 'burndown', datePropertyId: 'done' });
    const data = buildChartSeries(
      [row({ done: '2026-11-02' })],
      c,
      resolveChartProperties(db, c),
      ctx,
      '2026-11-02'
    );
    expect(data.values).toEqual([1, 0]);
    expect(data.labels).toEqual(['01 Nov 2026', '02 Nov 2026']);
    expect(data.seriesName).toBe('chartBlock.seriesRemaining');
  });

  it('refuses a burndown with no date property (a caller bug)', () => {
    const c = config({ chartType: 'burndown' });
    expect(() => buildChartSeries([], c, resolveChartProperties(db, c), ctx, '2026-11-02')).toThrow(
      /without a date property/
    );
  });
});
