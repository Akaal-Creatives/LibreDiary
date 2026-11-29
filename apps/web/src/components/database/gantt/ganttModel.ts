/**
 * Gantt view model: turns database rows and the view config into bars, list
 * items and timeline geometry. No Vue here, so the maths is unit tested.
 */
import type { DatabaseProperty, DatabaseRow, GanttViewConfig, GanttZoom } from '@librediary/shared';
import { formatDay, ganttViewConfigSchema, parseDay } from '@librediary/shared';

export const ROW_HEIGHT = 36;
export const HEADER_HEIGHT = 48;
export const LIST_WIDTH = 240;

/** Width of one day in pixels at each zoom. */
export const DAY_WIDTH: Record<GanttZoom, number> = {
  day: 32,
  week: 14,
  month: 5,
  quarter: 2,
};

export const ZOOMS: readonly GanttZoom[] = ['day', 'week', 'month', 'quarter'];

type PropertyType = DatabaseProperty['type'];

/** The config properties, each checked to exist with an allowed type. */
export interface ResolvedGanttConfig {
  start: DatabaseProperty | null;
  end: DatabaseProperty | null;
  duration: DatabaseProperty | null;
  dependency: DatabaseProperty | null;
  progress: DatabaseProperty | null;
  colour: DatabaseProperty | null;
  group: DatabaseProperty | null;
  zoom: GanttZoom;
  showCriticalPath: boolean;
}

const GANTT_PROPERTY_TYPES = {
  start: ['DATE'],
  end: ['DATE'],
  duration: ['NUMBER'],
  dependency: ['RELATION'],
  progress: ['NUMBER'],
  colour: ['SELECT'],
  group: ['SELECT', 'PERSON'],
} as const satisfies Record<string, readonly PropertyType[]>;

export type GanttSlot = keyof typeof GANTT_PROPERTY_TYPES;

const CONFIG_KEY: Record<GanttSlot, keyof GanttViewConfig> = {
  start: 'startProperty',
  end: 'endProperty',
  duration: 'durationProperty',
  dependency: 'dependencyProperty',
  progress: 'progressProperty',
  colour: 'colourProperty',
  group: 'groupProperty',
};

export function configKeyOf(slot: GanttSlot): keyof GanttViewConfig {
  return CONFIG_KEY[slot];
}

/** The properties a slot may use. A dependency must point back at this database. */
export function propertiesForSlot(
  slot: GanttSlot,
  properties: readonly DatabaseProperty[],
  databaseId: string
): DatabaseProperty[] {
  const types: readonly PropertyType[] = GANTT_PROPERTY_TYPES[slot];
  return properties.filter((p) => {
    if (!types.includes(p.type)) return false;
    if (slot !== 'dependency') return true;
    const config = p.config as Record<string, unknown> | null;
    return config?.targetDatabaseId === databaseId;
  });
}

/**
 * Read the view config at the boundary. A property that was deleted, or that
 * no longer has an allowed type, resolves to null, so the view falls back to
 * its set-up prompt and never reads the wrong cells.
 */
export function resolveGanttConfig(
  rawConfig: unknown,
  properties: readonly DatabaseProperty[],
  databaseId: string
): ResolvedGanttConfig {
  const parsed = ganttViewConfigSchema.safeParse(rawConfig ?? {});
  const config: GanttViewConfig = parsed.success ? parsed.data : {};
  const pick = (slot: GanttSlot): DatabaseProperty | null => {
    const id = config[CONFIG_KEY[slot]];
    if (typeof id !== 'string') return null;
    return propertiesForSlot(slot, properties, databaseId).find((p) => p.id === id) ?? null;
  };
  const end = pick('end');
  return {
    start: pick('start'),
    end,
    // An end date wins over a duration
    duration: end ? null : pick('duration'),
    dependency: pick('dependency'),
    progress: pick('progress'),
    colour: pick('colour'),
    group: pick('group'),
    zoom: config.zoom ?? 'week',
    showCriticalPath: config.showCriticalPath ?? true,
  };
}

export interface GanttBar {
  id: string;
  title: string;
  start: number;
  end: number;
  milestone: boolean;
  deps: string[];
  /** 0 to 100, or null when no progress property is set or the cell is empty. */
  progress: number | null;
  colour: string | null;
  groupKey: string;
}

export interface GanttUndated {
  id: string;
  title: string;
  groupKey: string;
}

function cellsOf(row: DatabaseRow): Record<string, unknown> {
  return row.cells as Record<string, unknown>;
}

/** The ids in a RELATION cell, without duplicates or blanks. */
export function dependencyIds(row: DatabaseRow, dependency: DatabaseProperty | null): string[] {
  if (!dependency) return [];
  const value = cellsOf(row)[dependency.id];
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === 'string' && v.length > 0))];
}

/** The task length in days from a duration cell: null when empty or not a whole number >= 0. */
function durationDays(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

function progressOf(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, n));
}

function selectColour(property: DatabaseProperty | null, value: unknown): string | null {
  if (!property || typeof value !== 'string') return null;
  const options = (
    property.config as { options?: Array<{ label: string; colour?: string }> } | null
  )?.options;
  const colour = options?.find((o) => o.label === value)?.colour;
  return colour && /^#[0-9a-f]{6}$/i.test(colour) ? colour : null;
}

const NO_GROUP = '__none__';

function groupKeyOf(row: DatabaseRow, group: DatabaseProperty | null): string {
  if (!group) return NO_GROUP;
  const value = cellsOf(row)[group.id];
  return typeof value === 'string' && value !== '' ? value : NO_GROUP;
}

/** The last day of a task and whether it is a milestone, from its start day and cells. */
function taskEnd(
  cells: Record<string, unknown>,
  config: ResolvedGanttConfig,
  start: number
): { end: number; milestone: boolean } {
  if (config.end) {
    const endDay = parseDay(cells[config.end.id]);
    const end = endDay !== null && endDay >= start ? endDay : start;
    return { end, milestone: end === start };
  }
  const days = config.duration ? durationDays(cells[config.duration.id]) : null;
  if (days === 0) return { end: start, milestone: true };
  return { end: days === null ? start : start + days - 1, milestone: false };
}

/**
 * Bars for rows with a start date. The end comes from the end-date property,
 * else from the duration (duration 0 is a milestone), else the task is one
 * day. A task whose end is before its start is drawn as one day on its start.
 */
export function buildBars(
  rows: readonly DatabaseRow[],
  config: ResolvedGanttConfig,
  titleProperty: DatabaseProperty | null
): { bars: GanttBar[]; undated: GanttUndated[] } {
  const bars: GanttBar[] = [];
  const undated: GanttUndated[] = [];
  for (const row of rows) {
    const cells = cellsOf(row);
    const title = titleProperty ? String(cells[titleProperty.id] ?? '') : '';
    const groupKey = groupKeyOf(row, config.group);
    const start = config.start ? parseDay(cells[config.start.id]) : null;
    if (start === null) {
      undated.push({ id: row.id, title, groupKey });
      continue;
    }
    bars.push({
      id: row.id,
      title,
      start,
      ...taskEnd(cells, config, start),
      deps: dependencyIds(row, config.dependency),
      progress: config.progress ? progressOf(cells[config.progress.id]) : null,
      colour: selectColour(config.colour, cells[config.colour?.id ?? '']),
      groupKey,
    });
  }
  return { bars, undated };
}

/**
 * The cells to write for a task's new range. With an end-date property both
 * dates are written. With a duration property the duration is written only
 * when the length changed, so a moved milestone keeps its duration of 0.
 */
export function cellsForRange(
  config: ResolvedGanttConfig,
  before: { start: number; end: number; milestone: boolean },
  range: { start: number; end: number }
): Record<string, unknown> {
  if (!config.start) throw new Error('cellsForRange: no start property');
  if (range.end < range.start) throw new Error('cellsForRange: end before start');
  const cells: Record<string, unknown> = { [config.start.id]: formatDay(range.start) };
  if (config.end) {
    cells[config.end.id] = formatDay(range.end);
  } else if (config.duration) {
    const lengthChanged = range.end - range.start !== before.end - before.start;
    if (lengthChanged) cells[config.duration.id] = range.end - range.start + 1;
  }
  return cells;
}

// ===========================================
// LIST ITEMS (groups and rows, virtualised)
// ===========================================

export type GanttListItem =
  | { kind: 'group'; key: string; label: string; count: number }
  | { kind: 'task'; id: string; title: string; bar: GanttBar | null };

export interface GroupLabel {
  key: string;
  label: string;
}

/**
 * Flatten bars and undated rows into list items in row order. With a group
 * property, each group gets a header in the given order, then "no value".
 */
export function buildListItems(
  order: readonly string[],
  bars: readonly GanttBar[],
  undated: readonly GanttUndated[],
  groups: readonly GroupLabel[] | null,
  noValueLabel: string
): GanttListItem[] {
  const barById = new Map(bars.map((b) => [b.id, b]));
  const undatedById = new Map(undated.map((u) => [u.id, u]));
  const tasks: Array<{ id: string; title: string; groupKey: string; bar: GanttBar | null }> = [];
  for (const id of order) {
    const bar = barById.get(id);
    const plain = undatedById.get(id);
    if (bar) tasks.push({ id, title: bar.title, groupKey: bar.groupKey, bar });
    else if (plain) tasks.push({ id, title: plain.title, groupKey: plain.groupKey, bar: null });
  }
  const toItem = (t: (typeof tasks)[number]): GanttListItem => ({
    kind: 'task',
    id: t.id,
    title: t.title,
    bar: t.bar,
  });
  if (!groups) return tasks.map(toItem);

  const items: GanttListItem[] = [];
  const known = new Set(groups.map((g) => g.key));
  const sections: GroupLabel[] = [...groups, { key: NO_GROUP, label: noValueLabel }];
  for (const section of sections) {
    const members = tasks.filter((t) =>
      section.key === NO_GROUP ? !known.has(t.groupKey) : t.groupKey === section.key
    );
    if (members.length === 0) continue;
    items.push({ kind: 'group', key: section.key, label: section.label, count: members.length });
    items.push(...members.map(toItem));
  }
  return items;
}

// ===========================================
// TIMELINE GEOMETRY
// ===========================================

/** Monday on or before the day (day 0, 01/01/1970, was a Thursday). */
export function startOfWeek(day: number): number {
  return day - ((((day + 3) % 7) + 7) % 7);
}

function utcParts(day: number): { year: number; month: number } {
  const date = new Date(day * 86_400_000);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() };
}

function dayOfUtc(year: number, month: number, date = 1): number {
  return Math.round(Date.UTC(year, month, date) / 86_400_000);
}

function startOfMonth(day: number): number {
  const { year, month } = utcParts(day);
  return dayOfUtc(year, month);
}

function startOfQuarter(day: number): number {
  const { year, month } = utcParts(day);
  return dayOfUtc(year, month - (month % 3));
}

/** The first and last day the timeline shows, padded and snapped to the zoom unit. */
export function timelineRange(
  bars: readonly { start: number; end: number }[],
  today: number,
  zoom: GanttZoom
): { start: number; end: number } {
  let first = today;
  let last = today;
  for (const bar of bars) {
    first = Math.min(first, bar.start);
    last = Math.max(last, bar.end);
  }
  switch (zoom) {
    case 'day':
      return { start: startOfWeek(first - 7), end: startOfWeek(last + 14) + 6 };
    case 'week':
      return { start: startOfWeek(first - 14), end: startOfWeek(last + 28) + 6 };
    case 'month': {
      const { year, month } = utcParts(last);
      return { start: startOfMonth(first - 31), end: dayOfUtc(year, month + 3) - 1 };
    }
    case 'quarter': {
      const { year, month } = utcParts(last);
      return {
        start: startOfQuarter(first - 92),
        end: dayOfUtc(year, month - (month % 3) + 6) - 1,
      };
    }
  }
}

export interface Tick {
  day: number;
  /** Days this tick covers, so labels can be centred. */
  span: number;
  label: string;
}

function makeFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' });
}

/**
 * Header ticks that touch the window [from, to]. Major ticks are the upper row
 * (month or year), minor ticks the lower row (day, week, month or quarter).
 */
export function headerTicks(
  zoom: GanttZoom,
  from: number,
  to: number,
  locale: string,
  quarterLabel: (quarter: number) => string
): { major: Tick[]; minor: Tick[] } {
  if (to < from) return { major: [], minor: [] };
  const monthYear = makeFormatter(locale, { month: 'short', year: 'numeric' });
  const monthOnly = makeFormatter(locale, { month: 'short' });
  const year = makeFormatter(locale, { year: 'numeric' });
  const dayNum = makeFormatter(locale, { day: 'numeric' });
  const dayMonth = makeFormatter(locale, { day: 'numeric', month: 'short' });
  const date = (day: number): Date => new Date(day * 86_400_000);

  const months = (fmt: Intl.DateTimeFormat): Tick[] => {
    const ticks: Tick[] = [];
    for (let d = startOfMonth(from); d <= to;) {
      const { year: y, month: m } = utcParts(d);
      const next = dayOfUtc(y, m + 1);
      ticks.push({ day: d, span: next - d, label: fmt.format(date(d)) });
      d = next;
    }
    return ticks;
  };
  const years = (): Tick[] => {
    const ticks: Tick[] = [];
    for (let d = dayOfUtc(utcParts(from).year, 0); d <= to;) {
      const next = dayOfUtc(utcParts(d).year + 1, 0);
      ticks.push({ day: d, span: next - d, label: year.format(date(d)) });
      d = next;
    }
    return ticks;
  };

  switch (zoom) {
    case 'day': {
      const minor: Tick[] = [];
      for (let d = from; d <= to; d++)
        minor.push({ day: d, span: 1, label: dayNum.format(date(d)) });
      return { major: months(monthYear), minor };
    }
    case 'week': {
      const minor: Tick[] = [];
      for (let d = startOfWeek(from); d <= to; d += 7) {
        minor.push({ day: d, span: 7, label: dayMonth.format(date(d)) });
      }
      return { major: months(monthYear), minor };
    }
    case 'month':
      return { major: years(), minor: months(monthOnly) };
    case 'quarter': {
      const minor: Tick[] = [];
      for (let d = startOfQuarter(from); d <= to;) {
        const { year: y, month: m } = utcParts(d);
        const next = dayOfUtc(y, m + 3);
        minor.push({ day: d, span: next - d, label: quarterLabel(Math.floor(m / 3) + 1) });
        d = next;
      }
      return { major: years(), minor };
    }
  }
}

/** The list items to render for a scroll position: [first, last) with overscan. */
export function visibleRange(
  scrollTop: number,
  viewportHeight: number,
  count: number,
  overscan = 8
): { first: number; last: number } {
  const first = Math.min(count, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - overscan));
  const last = Math.min(count, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + overscan);
  return { first, last: Math.max(first, last) };
}

/** Whole days moved by a pointer drag of dx pixels. */
export function dragDays(dx: number, zoom: GanttZoom): number {
  return Math.round(dx / DAY_WIDTH[zoom]) || 0;
}

export type DragMode = 'move' | 'start' | 'end';

/** The new range of a bar after a drag or a key press of `days`. */
export function applyDrag(
  bar: { start: number; end: number },
  mode: DragMode,
  days: number
): { start: number; end: number } {
  switch (mode) {
    case 'move':
      return { start: bar.start + days, end: bar.end + days };
    case 'start':
      return { start: Math.min(bar.start + days, bar.end), end: bar.end };
    case 'end':
      return { start: bar.start, end: Math.max(bar.end + days, bar.start) };
  }
}

/** The move an arrow key asks for on a focused bar, or null for any other key. */
export function keyMove(event: {
  key: string;
  shiftKey: boolean;
}): { mode: DragMode; days: number } | null {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return null;
  return { mode: event.shiftKey ? 'end' : 'move', days: event.key === 'ArrowLeft' ? -1 : 1 };
}

/**
 * An elbow arrow from the end of a predecessor bar to the start of a
 * successor bar, in timeline pixels. Rows are list item indexes.
 */
export function arrowPath(fromRow: number, fromX: number, toRow: number, toX: number): string {
  const y1 = fromRow * ROW_HEIGHT + ROW_HEIGHT / 2;
  const y2 = toRow * ROW_HEIGHT + ROW_HEIGHT / 2;
  const out = fromX + 8;
  if (toX - 8 >= out) {
    return `M${fromX},${y1} H${toX - 8} V${y2} H${toX}`;
  }
  // The successor starts before the predecessor ends: go round below the predecessor row
  const midY = y1 + (y2 >= y1 ? ROW_HEIGHT / 2 : -ROW_HEIGHT / 2);
  return `M${fromX},${y1} H${out} V${midY} H${toX - 8} V${y2} H${toX}`;
}
