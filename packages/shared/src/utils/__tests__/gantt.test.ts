import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cascadeSchedule,
  criticalPath,
  cycleIfDepsChange,
  findCycle,
  formatDay,
  localToday,
  parseDay,
  type GanttTask,
} from '../gantt';

const d = (value: string): number => {
  const day = parseDay(value);
  if (day === null) throw new Error(`bad fixture date ${value}`);
  return day;
};

function task(id: string, start: string, end: string, deps: string[] = []): GanttTask {
  return { id, start: d(start), end: d(end), deps };
}

describe('parseDay / formatDay', () => {
  it('round-trips a date cell', () => {
    expect(formatDay(d('2027-01-31'))).toBe('2027-01-31');
    expect(d('1970-01-02')).toBe(1);
  });

  it('cuts an ISO datetime to its date', () => {
    expect(formatDay(d('2027-05-06T23:30:00.000Z'))).toBe('2027-05-06');
  });

  it('refuses values that are not real dates', () => {
    for (const bad of ['2027-02-30', '2027-13-01', '27-01-01', 'soon', '', '2027-1-1']) {
      expect(parseDay(bad)).toBeNull();
    }
    expect(parseDay(20270101)).toBeNull();
    expect(parseDay(null)).toBeNull();
  });

  it('refuses a fractional day when formatting', () => {
    expect(() => formatDay(1.5)).toThrow();
  });

  describe('in a time zone west of UTC across a DST change', () => {
    const savedTz = process.env.TZ;
    beforeEach(() => {
      process.env.TZ = 'America/New_York';
    });
    afterEach(() => {
      process.env.TZ = savedTz;
    });

    it('adds whole days without slipping a date', () => {
      // US clocks go forward on 14/03/2027
      const before = d('2027-03-13');
      expect(formatDay(before + 1)).toBe('2027-03-14');
      expect(formatDay(before + 2)).toBe('2027-03-15');
      // and back on 07/11/2027
      expect(formatDay(d('2027-11-06') + 2)).toBe('2027-11-08');
    });

    it('takes today from the local clock, not from UTC', () => {
      // 20:30 on 13/03 in New York is already 14/03 in UTC
      expect(formatDay(localToday(new Date('2027-03-14T01:30:00Z')))).toBe('2027-03-13');
    });
  });
});

describe('findCycle', () => {
  it('returns null for a graph with no cycle', () => {
    expect(
      findCycle([
        { id: 'a', deps: [] },
        { id: 'b', deps: ['a'] },
        { id: 'c', deps: ['a', 'b'] },
      ])
    ).toBeNull();
  });

  it('finds a loop of three in the order work flows', () => {
    // a waits for c, b waits for a, c waits for b
    const cycle = findCycle([
      { id: 'a', deps: ['c'] },
      { id: 'b', deps: ['a'] },
      { id: 'c', deps: ['b'] },
    ]);
    expect(cycle).not.toBeNull();
    expect(cycle![0]).toBe(cycle![cycle!.length - 1]);
    expect(new Set(cycle)).toEqual(new Set(['a', 'b', 'c']));
    // each id is a predecessor of the next one
    const deps: Record<string, string[]> = { a: ['c'], b: ['a'], c: ['b'] };
    for (let i = 0; i < cycle!.length - 1; i++) {
      expect(deps[cycle![i + 1]!]).toContain(cycle![i]);
    }
  });

  it('finds a task that depends on itself', () => {
    expect(findCycle([{ id: 'a', deps: ['a'] }])).toEqual(['a', 'a']);
  });

  it('ignores ids of rows that no longer exist', () => {
    expect(findCycle([{ id: 'a', deps: ['gone'] }])).toBeNull();
  });

  it('copes with a chain of 5000 tasks', () => {
    const nodes = Array.from({ length: 5000 }, (_, i) => ({
      id: `t${i}`,
      deps: i === 0 ? [] : [`t${i - 1}`],
    }));
    expect(findCycle(nodes)).toBeNull();
    nodes[0] = { id: 't0', deps: ['t4999'] };
    expect(findCycle(nodes)).toHaveLength(5001);
  });
});

describe('cycleIfDepsChange', () => {
  const nodes = [
    { id: 'a', deps: [] },
    { id: 'b', deps: ['a'] },
    { id: 'c', deps: ['b'] },
  ];

  it('refuses a new dependency that closes a loop', () => {
    const cycle = cycleIfDepsChange(nodes, 'a', ['c']);
    expect(cycle).toHaveLength(4);
    expect(new Set(cycle)).toEqual(new Set(['a', 'b', 'c']));
  });

  it('allows a dependency that makes no loop', () => {
    expect(cycleIfDepsChange(nodes, 'c', ['a', 'b'])).toBeNull();
  });

  it('throws for a task that is not in the graph', () => {
    expect(() => cycleIfDepsChange(nodes, 'zz', [])).toThrow();
  });
});

describe('cascadeSchedule', () => {
  const plan = (): GanttTask[] => [
    task('design', '2027-01-04', '2027-01-08'),
    task('build', '2027-01-11', '2027-01-15', ['design']),
    task('test', '2027-01-18', '2027-01-19', ['build']),
    task('docs', '2027-01-11', '2027-01-12', ['design']),
    task('other', '2027-01-04', '2027-01-05'),
  ];

  it('pushes dependents so each starts the day after its predecessor ends', () => {
    const result = cascadeSchedule(plan(), 'design', {
      start: d('2027-01-07'),
      end: d('2027-01-13'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const changes = Object.fromEntries(
      [...result.value].map(([id, r]) => [id, [formatDay(r.start), formatDay(r.end)]])
    );
    expect(changes).toEqual({
      design: ['2027-01-07', '2027-01-13'],
      build: ['2027-01-14', '2027-01-18'],
      test: ['2027-01-19', '2027-01-20'],
      docs: ['2027-01-14', '2027-01-15'],
    });
  });

  it('keeps the length of every pushed task', () => {
    const result = cascadeSchedule(plan(), 'design', {
      start: d('2027-01-20'),
      end: d('2027-01-24'),
    });
    if (!result.ok) throw new Error('unexpected cycle');
    const build = result.value.get('build')!;
    expect(build.end - build.start).toBe(4);
  });

  it('does not pull dependents earlier when a task moves earlier', () => {
    const result = cascadeSchedule(plan(), 'design', {
      start: d('2027-01-01'),
      end: d('2027-01-05'),
    });
    if (!result.ok) throw new Error('unexpected cycle');
    expect([...result.value.keys()]).toEqual(['design']);
  });

  it('leaves a dependent alone while the gap still holds', () => {
    // design ends on 09/01, build starts on 11/01: no push needed
    const result = cascadeSchedule(plan(), 'design', {
      start: d('2027-01-05'),
      end: d('2027-01-09'),
    });
    if (!result.ok) throw new Error('unexpected cycle');
    expect(result.value.has('build')).toBe(false);
  });

  it('uses the latest of several predecessors', () => {
    const tasks = [
      task('a', '2027-01-01', '2027-01-02'),
      task('b', '2027-01-01', '2027-01-10'),
      task('c', '2027-01-11', '2027-01-12', ['a', 'b']),
    ];
    const result = cascadeSchedule(tasks, 'a', { start: d('2027-01-01'), end: d('2027-01-05') });
    if (!result.ok) throw new Error('unexpected cycle');
    expect(result.value.has('c')).toBe(false);
    const later = cascadeSchedule(tasks, 'b', { start: d('2027-01-01'), end: d('2027-01-15') });
    if (!later.ok) throw new Error('unexpected cycle');
    expect(formatDay(later.value.get('c')!.start)).toBe('2027-01-16');
  });

  it('does not touch tasks the moved task does not lead to', () => {
    const tasks = [...plan(), task('late', '2027-01-01', '2027-01-02', ['other'])];
    // "late" already breaks its dependency on "other", but moving "design" must not fix it
    const result = cascadeSchedule(tasks, 'design', {
      start: d('2027-01-05'),
      end: d('2027-01-09'),
    });
    if (!result.ok) throw new Error('unexpected cycle');
    expect(result.value.has('late')).toBe(false);
  });

  it('refuses to cascade through a cycle', () => {
    const tasks = [
      task('a', '2027-01-01', '2027-01-02', ['b']),
      task('b', '2027-01-03', '2027-01-04', ['a']),
    ];
    const result = cascadeSchedule(tasks, 'a', { start: d('2027-01-02'), end: d('2027-01-03') });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(new Set(result.cycle)).toEqual(new Set(['a', 'b']));
  });

  it('throws on an end before the start', () => {
    expect(() => cascadeSchedule(plan(), 'design', { start: 10, end: 9 })).toThrow();
    expect(() => cascadeSchedule(plan(), 'nope', { start: 1, end: 2 })).toThrow();
  });
});

describe('criticalPath', () => {
  // Known fixture: the long chain A -> B -> D sets the end date.
  //   A 01-03   B 04-07 (after A)   C 04-05 (after A)   D 08-10 (after B and C)
  //   E 01-02   F 03-04 (after E)   G 01-01   H 06-10 (after G, gap of 4 days)
  const fixture = (): GanttTask[] => [
    task('A', '2027-03-01', '2027-03-03'),
    task('B', '2027-03-04', '2027-03-07', ['A']),
    task('C', '2027-03-04', '2027-03-05', ['A']),
    task('D', '2027-03-08', '2027-03-10', ['B', 'C']),
    task('E', '2027-03-01', '2027-03-02'),
    task('F', '2027-03-03', '2027-03-04', ['E']),
    task('G', '2027-03-01', '2027-03-01'),
    task('H', '2027-03-06', '2027-03-10', ['G']),
  ];

  it('highlights the tasks with no float', () => {
    const result = criticalPath(fixture());
    expect(result.ok).toBe(true);
    if (result.ok) expect([...result.value].sort()).toEqual(['A', 'B', 'D', 'H']);
  });

  it('marks a task that breaks its dependency as critical', () => {
    const tasks = [
      task('x', '2027-03-01', '2027-03-05'),
      task('y', '2027-03-03', '2027-03-04', ['x']),
    ];
    const result = criticalPath(tasks);
    if (!result.ok) throw new Error('unexpected cycle');
    expect(result.value.has('x')).toBe(true);
  });

  it('returns an empty set for no tasks', () => {
    const result = criticalPath([]);
    expect(result.ok && result.value.size).toBe(0);
  });

  it('refuses a cycle', () => {
    const tasks = [task('a', '2027-01-01', '2027-01-02', ['a'])];
    expect(criticalPath(tasks).ok).toBe(false);
  });
});
