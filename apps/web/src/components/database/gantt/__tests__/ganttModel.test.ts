import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseProperty, DatabaseRow } from '@librediary/shared';
import { formatDay, parseDay } from '@librediary/shared';
import {
  DAY_WIDTH,
  ROW_HEIGHT,
  applyDrag,
  buildBars,
  buildListItems,
  cellsForRange,
  dragDays,
  headerTicks,
  resolveGanttConfig,
  startOfWeek,
  timelineRange,
  visibleRange,
} from '../ganttModel';

const day = (s: string): number => {
  const d = parseDay(s);
  if (d === null) throw new Error(`bad date ${s}`);
  return d;
};

function prop(
  id: string,
  type: DatabaseProperty['type'],
  config: Record<string, unknown> | null = null
): DatabaseProperty {
  return { id, databaseId: 'db-1', name: id, type, position: 0, config } as DatabaseProperty;
}

const properties: DatabaseProperty[] = [
  prop('title', 'TEXT'),
  prop('start', 'DATE'),
  prop('end', 'DATE'),
  prop('days', 'NUMBER'),
  prop('deps', 'RELATION', { targetDatabaseId: 'db-1' }),
  prop('otherDb', 'RELATION', { targetDatabaseId: 'db-2' }),
  prop('done', 'NUMBER'),
  prop('status', 'SELECT', {
    options: [
      { label: 'Plan', colour: '#4f7cac' },
      { label: 'Build', colour: 'red' },
    ],
  }),
];

function row(id: string, cells: Record<string, unknown>, position = 0): DatabaseRow {
  return { id, databaseId: 'db-1', position, cells } as unknown as DatabaseRow;
}

describe('resolveGanttConfig', () => {
  it('resolves the configured properties', () => {
    const c = resolveGanttConfig(
      { startProperty: 'start', endProperty: 'end', dependencyProperty: 'deps', zoom: 'month' },
      properties,
      'db-1'
    );
    expect(c.start?.id).toBe('start');
    expect(c.end?.id).toBe('end');
    expect(c.dependency?.id).toBe('deps');
    expect(c.zoom).toBe('month');
    expect(c.showCriticalPath).toBe(true);
  });

  it('drops a deleted property or one of the wrong type', () => {
    const c = resolveGanttConfig(
      { startProperty: 'gone', endProperty: 'title', progressProperty: 'start' },
      properties,
      'db-1'
    );
    expect(c.start).toBeNull();
    expect(c.end).toBeNull();
    expect(c.progress).toBeNull();
  });

  it('refuses a relation to another database as the dependency', () => {
    const c = resolveGanttConfig({ dependencyProperty: 'otherDb' }, properties, 'db-1');
    expect(c.dependency).toBeNull();
  });

  it('prefers the end date over the duration', () => {
    const c = resolveGanttConfig(
      { startProperty: 'start', endProperty: 'end', durationProperty: 'days' },
      properties,
      'db-1'
    );
    expect(c.duration).toBeNull();
  });

  it('falls back to defaults for a config it cannot read', () => {
    const c = resolveGanttConfig({ zoom: 'decade', startProperty: 7 }, properties, 'db-1');
    expect(c.start).toBeNull();
    expect(c.zoom).toBe('week');
    expect(resolveGanttConfig(null, properties, 'db-1').start).toBeNull();
  });
});

describe('buildBars', () => {
  const endConfig = resolveGanttConfig(
    {
      startProperty: 'start',
      endProperty: 'end',
      dependencyProperty: 'deps',
      progressProperty: 'done',
      colourProperty: 'status',
    },
    properties,
    'db-1'
  );
  const durationConfig = resolveGanttConfig(
    { startProperty: 'start', durationProperty: 'days' },
    properties,
    'db-1'
  );
  const title = properties[0]!;

  it('makes a bar from the start and end dates', () => {
    const { bars, undated } = buildBars(
      [
        row('a', {
          title: 'Design',
          start: '2027-01-04',
          end: '2027-01-08',
          deps: ['b', 'b', ''],
          done: 140,
          status: 'Plan',
        }),
        row('b', { title: 'No date' }),
      ],
      endConfig,
      title
    );
    expect(undated).toEqual([{ id: 'b', title: 'No date', groupKey: '__none__' }]);
    expect(bars).toHaveLength(1);
    expect(bars[0]).toMatchObject({
      id: 'a',
      start: day('2027-01-04'),
      end: day('2027-01-08'),
      milestone: false,
      deps: ['b'],
      progress: 100,
      colour: '#4f7cac',
    });
  });

  it('treats start = end, a missing end and an end before the start as one day', () => {
    const { bars } = buildBars(
      [
        row('m', { start: '2027-01-04', end: '2027-01-04' }),
        row('n', { start: '2027-01-04' }),
        row('o', { start: '2027-01-04', end: '2027-01-01' }),
      ],
      endConfig,
      title
    );
    for (const bar of bars) {
      expect(bar.start).toBe(bar.end);
      expect(bar.milestone).toBe(true);
    }
  });

  it('ignores a colour that is not a hex colour', () => {
    const { bars } = buildBars(
      [row('x', { start: '2027-01-04', status: 'Build' })],
      endConfig,
      title
    );
    expect(bars[0]!.colour).toBeNull();
  });

  it('reads a duration in days, with 0 as a milestone', () => {
    const { bars } = buildBars(
      [
        row('a', { start: '2027-01-04', days: 5 }),
        row('b', { start: '2027-01-04', days: 0 }),
        row('c', { start: '2027-01-04', days: -2 }),
      ],
      durationConfig,
      title
    );
    expect(formatDay(bars[0]!.end)).toBe('2027-01-08');
    expect(bars[1]!.milestone).toBe(true);
    expect(bars[2]!.milestone).toBe(false);
    expect(bars[2]!.end).toBe(bars[2]!.start);
  });
});

describe('cellsForRange', () => {
  const endConfig = resolveGanttConfig(
    { startProperty: 'start', endProperty: 'end' },
    properties,
    'db-1'
  );
  const durationConfig = resolveGanttConfig(
    { startProperty: 'start', durationProperty: 'days' },
    properties,
    'db-1'
  );

  describe('west of UTC across a DST change', () => {
    const savedTz = process.env.TZ;
    beforeEach(() => {
      process.env.TZ = 'America/Los_Angeles';
    });
    afterEach(() => {
      process.env.TZ = savedTz;
    });

    it('writes the dragged dates as UTC day strings', () => {
      // US clocks go forward on 14/03/2027
      const before = { start: day('2027-03-12'), end: day('2027-03-13'), milestone: false };
      const moved = applyDrag(before, 'move', dragDays(3 * DAY_WIDTH.week, 'week'));
      expect(cellsForRange(endConfig, before, moved)).toEqual({
        start: '2027-03-15',
        end: '2027-03-16',
      });
    });
  });

  it('writes the duration only when the length changes', () => {
    const before = { start: day('2027-01-04'), end: day('2027-01-04'), milestone: true };
    expect(
      cellsForRange(durationConfig, before, { start: before.start + 2, end: before.end + 2 })
    ).toEqual({
      start: '2027-01-06',
    });
    const bar = { start: day('2027-01-04'), end: day('2027-01-08'), milestone: false };
    expect(cellsForRange(durationConfig, bar, applyDrag(bar, 'end', 2))).toEqual({
      start: '2027-01-04',
      days: 7,
    });
  });

  it('throws on an end before the start or with no start property', () => {
    const bar = { start: 10, end: 12, milestone: false };
    expect(() => cellsForRange(endConfig, bar, { start: 5, end: 4 })).toThrow();
    const noStart = resolveGanttConfig({}, properties, 'db-1');
    expect(() => cellsForRange(noStart, bar, bar)).toThrow();
  });
});

describe('applyDrag and dragDays', () => {
  const bar = { start: 100, end: 104 };

  it('moves, and resizes from either end without crossing over', () => {
    expect(applyDrag(bar, 'move', -3)).toEqual({ start: 97, end: 101 });
    expect(applyDrag(bar, 'start', 2)).toEqual({ start: 102, end: 104 });
    expect(applyDrag(bar, 'start', 9)).toEqual({ start: 104, end: 104 });
    expect(applyDrag(bar, 'end', -9)).toEqual({ start: 100, end: 100 });
  });

  it('turns pixels into whole days at each zoom', () => {
    expect(dragDays(DAY_WIDTH.day * 2 + 3, 'day')).toBe(2);
    expect(dragDays(-DAY_WIDTH.month * 10, 'month')).toBe(-10);
    expect(dragDays(1, 'week')).toBe(0);
    expect(Object.is(dragDays(-1, 'week'), -0)).toBe(false);
  });
});

describe('timeline geometry', () => {
  it('finds the Monday of a week', () => {
    expect(formatDay(startOfWeek(day('2027-01-07')))).toBe('2027-01-04');
    expect(formatDay(startOfWeek(day('2027-01-04')))).toBe('2027-01-04');
    expect(formatDay(startOfWeek(day('2027-01-10')))).toBe('2027-01-04');
  });

  it('pads the range around the bars and today', () => {
    const r = timelineRange(
      [{ start: day('2027-02-01'), end: day('2027-02-10') }],
      day('2027-01-20'),
      'week'
    );
    expect(r.start).toBeLessThan(day('2027-01-20'));
    expect(r.end).toBeGreaterThan(day('2027-02-10'));
    expect(formatDay(startOfWeek(r.start))).toBe(formatDay(r.start));
  });

  it('labels header ticks in UTC whatever the local zone', () => {
    const saved = process.env.TZ;
    process.env.TZ = 'Pacific/Honolulu';
    try {
      const { major, minor } = headerTicks(
        'day',
        day('2027-01-30'),
        day('2027-02-02'),
        'en-GB',
        (q) => `Q${q}`
      );
      expect(minor.map((t) => t.label)).toEqual(['30', '31', '1', '2']);
      expect(major.map((t) => t.label)).toEqual(['Jan 2027', 'Feb 2027']);
      const quarters = headerTicks(
        'quarter',
        day('2027-01-01'),
        day('2027-12-31'),
        'en-GB',
        (q) => `Q${q}`
      );
      expect(quarters.minor.map((t) => t.label)).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);
      expect(quarters.minor.map((t) => t.span)).toEqual([90, 91, 92, 92]);
    } finally {
      process.env.TZ = saved;
    }
  });

  it('renders only the rows in sight, plus overscan', () => {
    expect(visibleRange(0, 600, 500)).toEqual({ first: 0, last: Math.ceil(600 / ROW_HEIGHT) + 8 });
    const middle = visibleRange(250 * ROW_HEIGHT, 600, 500);
    expect(middle.first).toBe(242);
    expect(middle.last - middle.first).toBeLessThan(40);
    expect(visibleRange(1e9, 600, 500).last).toBe(500);
  });
});

describe('buildListItems', () => {
  const bars = [
    {
      id: 'a',
      title: 'A',
      start: 1,
      end: 2,
      milestone: false,
      deps: [],
      progress: null,
      colour: null,
      groupKey: 'Build',
    },
    {
      id: 'b',
      title: 'B',
      start: 1,
      end: 2,
      milestone: false,
      deps: [],
      progress: null,
      colour: null,
      groupKey: 'Plan',
    },
  ];
  const undated = [{ id: 'c', title: 'C', groupKey: 'Retired' }];

  it('keeps the row order without groups', () => {
    const items = buildListItems(['c', 'b', 'a', 'gone'], bars, undated, null, 'No value');
    expect(items.map((i) => (i.kind === 'task' ? i.id : i.key))).toEqual(['c', 'b', 'a']);
  });

  it('adds a header per group, in option order, then rows with no known value', () => {
    const items = buildListItems(
      ['a', 'b', 'c'],
      bars,
      undated,
      [
        { key: 'Plan', label: 'Plan' },
        { key: 'Build', label: 'Build' },
        { key: 'Empty', label: 'Empty' },
      ],
      'No value'
    );
    expect(items.map((i) => (i.kind === 'task' ? i.id : `#${i.label}:${i.count}`))).toEqual([
      '#Plan:1',
      'b',
      '#Build:1',
      'a',
      '#No value:1',
      'c',
    ]);
  });
});
