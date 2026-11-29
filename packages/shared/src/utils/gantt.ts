/**
 * Gantt view scheduling: calendar-day maths, dependency cycles, cascade and
 * critical path. Pure functions, so the web view and tests share one model.
 *
 * A day is a whole number of days since 1970-01-01 in UTC. Cells store days as
 * "YYYY-MM-DD" strings, so local time zones and DST never move a date.
 *
 * A task runs from `start` to `end`, both days inclusive. A dependency is
 * finish-to-start: a task starts on the day after each of its predecessors ends.
 */

const DAY_MS = 86_400_000;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;

/** Parse a "YYYY-MM-DD" cell (an ISO datetime is cut to its date) into a day number. */
export function parseDay(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = DAY_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  // Refuse dates that Date.UTC rolls over, such as 2027-02-30
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) return null;
  if (date.getUTCDate() !== day) return null;
  return Math.round(ms / DAY_MS);
}

/** Format a day number as the "YYYY-MM-DD" string a DATE cell stores. */
export function formatDay(day: number): string {
  if (!Number.isInteger(day)) throw new Error(`formatDay: ${day} is not a whole day`);
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** The day number of the calendar date the user sees on their own clock. */
export function localToday(now: Date = new Date()): number {
  return Math.round(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY_MS);
}

export interface GanttNode {
  id: string;
  /** Ids of the predecessors: this task starts after each of them ends. */
  deps: readonly string[];
}

export interface GanttTask extends GanttNode {
  start: number;
  end: number;
}

export interface DayRange {
  start: number;
  end: number;
}

export type ScheduleResult<T> = { ok: true; value: T } | { ok: false; cycle: string[] };

/** Successor lists from predecessor lists. Unknown ids are left out. */
function successorMap(nodes: readonly GanttNode[]): Map<string, string[]> {
  const ids = new Set(nodes.map((n) => n.id));
  const successors = new Map<string, string[]>();
  for (const node of nodes) successors.set(node.id, []);
  for (const node of nodes) {
    for (const dep of new Set(node.deps)) {
      if (ids.has(dep)) successors.get(dep)!.push(node.id);
    }
  }
  return successors;
}

/**
 * Find one dependency cycle. Returns its ids in order with the first id again
 * at the end (["a", "b", "a"]), or null if there is no cycle. A task that
 * depends on itself is a cycle of one (["a", "a"]).
 */
export function findCycle(nodes: readonly GanttNode[]): string[] | null {
  const searchFrom = createCycleSearch(nodes);
  for (const root of nodes) {
    const cycle = searchFrom(root.id);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Depth-first search over predecessors with an explicit stack, so a long
 * chain cannot overflow the call stack. The state is shared between roots,
 * so each node is searched once.
 */
function createCycleSearch(nodes: readonly GanttNode[]): (rootId: string) => string[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const state = new Map<string, 'open' | 'done'>();

  // Each path entry depends on the next one, and the last entry depends on dep.
  // Reversed, the loop reads in the order the work flows: predecessor, then successor.
  const loopFrom = (path: readonly string[], dep: string): string[] => {
    const loop = path.slice(path.indexOf(dep)).reverse();
    return [...loop, loop[0]!];
  };

  return (rootId) => {
    if (state.has(rootId)) return null;
    const path = [rootId];
    const cursor = [0];
    state.set(rootId, 'open');
    while (path.length > 0) {
      const top = path.length - 1;
      const dep = byId.get(path[top]!)!.deps[cursor[top]!++];
      if (dep === undefined) {
        state.set(path.pop()!, 'done');
        cursor.pop();
        continue;
      }
      const seen = byId.has(dep) ? (state.get(dep) ?? 'new') : 'done';
      if (seen === 'open') return loopFrom(path, dep);
      if (seen === 'new') {
        state.set(dep, 'open');
        path.push(dep);
        cursor.push(0);
      }
    }
    return null;
  };
}

/** The cycle that giving `taskId` these predecessors would make, or null if it makes none. */
export function cycleIfDepsChange(
  nodes: readonly GanttNode[],
  taskId: string,
  deps: readonly string[]
): string[] | null {
  if (!nodes.some((n) => n.id === taskId)) {
    throw new Error(`cycleIfDepsChange: unknown task ${taskId}`);
  }
  return findCycle(nodes.map((n) => (n.id === taskId ? { id: n.id, deps } : n)));
}

/** Kahn order of the nodes, predecessors first. */
function topologicalOrder(nodes: readonly GanttNode[]): ScheduleResult<string[]> {
  const cycle = findCycle(nodes);
  if (cycle) return { ok: false, cycle };
  const successors = successorMap(nodes);
  const ids = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    inDegree.set(node.id, new Set(node.deps.filter((d) => ids.has(d))).size);
  }
  const queue = nodes.filter((n) => inDegree.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    order.push(id);
    for (const next of successors.get(id)!) {
      const left = inDegree.get(next)! - 1;
      inDegree.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  if (order.length !== nodes.length) {
    throw new Error('topologicalOrder: graph has a cycle that findCycle missed');
  }
  return { ok: true, value: order };
}

function assertRange(range: DayRange, label: string): void {
  if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.end < range.start) {
    throw new Error(`${label}: invalid range ${range.start}..${range.end}`);
  }
}

/**
 * Move one task and push its dependents so that each starts after its
 * predecessors end. A dependent only moves later, never earlier, and keeps its
 * length. Tasks that the moved task does not lead to stay where they are.
 *
 * Returns the new range of every task that changes, the moved task included,
 * or the cycle that makes the push impossible.
 */
export function cascadeSchedule(
  tasks: readonly GanttTask[],
  movedId: string,
  moved: DayRange
): ScheduleResult<Map<string, DayRange>> {
  assertRange(moved, 'cascadeSchedule');
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (!byId.has(movedId)) throw new Error(`cascadeSchedule: unknown task ${movedId}`);
  for (const task of tasks) assertRange(task, `cascadeSchedule task ${task.id}`);

  const order = topologicalOrder(tasks);
  if (!order.ok) return order;

  const ranges = pushDependents(order.value, byId, successorMap(tasks), movedId, moved);
  const changed = new Map<string, DayRange>();
  for (const [id, range] of ranges) {
    const before = byId.get(id)!;
    if (range.start !== before.start || range.end !== before.end) changed.set(id, range);
  }
  return { ok: true, value: changed };
}

/** The first day a task may start: the day after its latest predecessor ends. */
function earliestStart(
  task: GanttTask,
  ranges: ReadonlyMap<string, DayRange>,
  byId: ReadonlyMap<string, GanttTask>
): number {
  let earliest = Number.NEGATIVE_INFINITY;
  for (const dep of task.deps) {
    const depRange = ranges.get(dep) ?? byId.get(dep);
    if (depRange) earliest = Math.max(earliest, depRange.end + 1);
  }
  return earliest;
}

/** Walk the tasks in dependency order from the moved task and push each one it reaches. */
function pushDependents(
  order: readonly string[],
  byId: ReadonlyMap<string, GanttTask>,
  successors: ReadonlyMap<string, string[]>,
  movedId: string,
  moved: DayRange
): Map<string, DayRange> {
  const reached = new Set<string>([movedId]);
  const ranges = new Map<string, DayRange>([[movedId, { start: moved.start, end: moved.end }]]);
  for (const id of order) {
    if (!reached.has(id)) continue;
    for (const next of successors.get(id)!) reached.add(next);
    if (id === movedId) continue;
    const task = byId.get(id)!;
    const shift = earliestStart(task, ranges, byId) - task.start;
    if (shift > 0) ranges.set(id, { start: task.start + shift, end: task.end + shift });
  }
  return ranges;
}

/**
 * The tasks on the critical path: those with no total float. A task's float is
 * how many days it can slip before the project's last day moves, with each
 * dependent starting the day after the task ends. Tasks that already break a
 * dependency have negative float and count as critical.
 */
export function criticalPath(tasks: readonly GanttTask[]): ScheduleResult<Set<string>> {
  for (const task of tasks) assertRange(task, `criticalPath task ${task.id}`);
  const critical = new Set<string>();
  if (tasks.length === 0) return { ok: true, value: critical };

  const order = topologicalOrder(tasks);
  if (!order.ok) return order;

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const successors = successorMap(tasks);
  const projectEnd = Math.max(...tasks.map((t) => t.end));
  const latestStart = new Map<string, number>();

  for (let i = order.value.length - 1; i >= 0; i--) {
    const id = order.value[i]!;
    const task = byId.get(id)!;
    let latestFinish = projectEnd;
    for (const next of successors.get(id)!) {
      latestFinish = Math.min(latestFinish, latestStart.get(next)! - 1);
    }
    latestStart.set(id, latestFinish - (task.end - task.start));
    if (latestFinish - task.end <= 0) critical.add(id);
  }
  return { ok: true, value: critical };
}
