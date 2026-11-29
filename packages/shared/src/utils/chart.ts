/**
 * Chart block data helpers: group database rows and aggregate them.
 * Pure functions, no DOM; the web chart block draws what these return.
 */

import type { DatabaseProperty, DatabaseRow } from '../types/index.js';

export const CHART_TYPES = ['bar', 'line', 'area', 'pie', 'doughnut', 'burndown'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export const CHART_AGGREGATIONS = ['count', 'sum', 'avg'] as const;
export type ChartAggregation = (typeof CHART_AGGREGATIONS)[number];

/** Most slices a pie or doughnut shows before the rest fold into "Other". */
export const CHART_MAX_SLICES = 8;
/** Most bars or points a bar, line or area chart shows before the rest fold into "Other". */
export const CHART_MAX_CATEGORIES = 50;
/** Most days a burndown shows; older days are cut. */
export const CHART_MAX_BURNDOWN_DAYS = 731;

/**
 * A group key. `value` holds the raw cell value as text (option label, user id,
 * YYYY-MM-DD day, number). The special kinds carry no value; the UI translates them.
 */
export type ChartGroupKey =
  | { kind: 'value'; value: string }
  | { kind: 'empty' }
  | { kind: 'checked' }
  | { kind: 'unchecked' }
  | { kind: 'other' }
  | { kind: 'all' };

export interface ChartGroup {
  key: ChartGroupKey;
  value: number;
  /** Rows that fed this group. */
  rowCount: number;
}

export interface ChartAggregateOptions {
  groupBy: DatabaseProperty | null;
  aggregation: ChartAggregation;
  /** Required for sum and avg; must be a NUMBER property. */
  valueProperty: DatabaseProperty | null;
  maxGroups: number;
}

export interface BurndownPoint {
  /** YYYY-MM-DD (UTC). */
  day: string;
  remaining: number;
}

type RowLike = Pick<DatabaseRow, 'cells' | 'createdAt' | 'updatedAt' | 'createdById'>;

/** Read a cell, with the row's own fields for the computed property types. */
export function readChartCell(row: RowLike, property: DatabaseProperty): unknown {
  const cell = row.cells[property.id];
  if (cell !== undefined && cell !== null && cell !== '') return cell;
  switch (property.type) {
    case 'CREATED_TIME':
      return row.createdAt;
    case 'UPDATED_TIME':
      return row.updatedAt;
    case 'CREATED_BY':
      return row.createdById;
    default:
      return cell;
  }
}

/** UTC day (YYYY-MM-DD) of a date cell, or null when the value is not a date. */
export function toUtcDay(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString().slice(0, 10);
}

const DATE_TYPES = new Set(['DATE', 'CREATED_TIME', 'UPDATED_TIME']);

const EMPTY: ChartGroupKey[] = [{ kind: 'empty' }];

function valueKey(value: string): ChartGroupKey {
  return { kind: 'value', value };
}

function multiSelectKeys(raw: unknown): ChartGroupKey[] {
  const labels = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string' && v !== '')
    : [];
  return labels.length > 0 ? [...new Set(labels)].map(valueKey) : EMPTY;
}

function dateKeys(raw: unknown): ChartGroupKey[] {
  const day = toUtcDay(raw);
  return day ? [valueKey(day)] : EMPTY;
}

function plainKeys(raw: unknown): ChartGroupKey[] {
  if (raw === undefined || raw === null || raw === '') return EMPTY;
  if (Array.isArray(raw)) return raw.length > 0 ? [valueKey(raw.map(String).join(', '))] : EMPTY;
  if (typeof raw === 'object') return [valueKey(JSON.stringify(raw))];
  return [valueKey(String(raw))];
}

/** Group keys one row falls into for a property. A multi-select row can fall into several. */
function keysForRow(row: RowLike, property: DatabaseProperty): ChartGroupKey[] {
  const raw = readChartCell(row, property);
  if (property.type === 'CHECKBOX') return [{ kind: raw === true ? 'checked' : 'unchecked' }];
  if (property.type === 'MULTI_SELECT') return multiSelectKeys(raw);
  if (DATE_TYPES.has(property.type)) return dateKeys(raw);
  return plainKeys(raw);
}

function keyId(key: ChartGroupKey): string {
  return key.kind === 'value' ? `v:${key.value}` : key.kind;
}

function numericValue(row: RowLike, property: DatabaseProperty): number | null {
  const raw = readChartCell(row, property);
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

interface Bucket {
  key: ChartGroupKey;
  rowCount: number;
  sum: number;
  numericCount: number;
}

function emptyBucket(key: ChartGroupKey): Bucket {
  return { key, rowCount: 0, sum: 0, numericCount: 0 };
}

function bucketValue(bucket: Bucket, aggregation: ChartAggregation): number {
  switch (aggregation) {
    case 'count':
      return bucket.rowCount;
    case 'sum':
      return bucket.sum;
    case 'avg':
      return bucket.numericCount === 0 ? 0 : bucket.sum / bucket.numericCount;
  }
}

const SPECIAL_RANK: Record<ChartGroupKey['kind'], number> = {
  value: 0,
  all: 0,
  checked: 0,
  unchecked: 1,
  empty: 2,
  other: 3,
};

const bucketText = (b: Bucket) => (b.key.kind === 'value' ? b.key.value : '');

function optionRank(property: DatabaseProperty): Map<string, number> {
  const options = (property.config?.options as Array<{ label?: unknown }> | undefined) ?? [];
  const rank = new Map<string, number>();
  options.forEach((o, i) => {
    if (typeof o?.label === 'string' && !rank.has(o.label)) rank.set(o.label, i);
  });
  return rank;
}

/** Comparator for value groups of a property type, or null to keep first-seen order. */
function valueComparator(property: DatabaseProperty): ((a: Bucket, b: Bucket) => number) | null {
  if (property.type === 'SELECT' || property.type === 'MULTI_SELECT') {
    const rank = optionRank(property);
    const at = (b: Bucket) => rank.get(bucketText(b)) ?? Number.MAX_SAFE_INTEGER;
    return (a, b) => at(a) - at(b);
  }
  if (DATE_TYPES.has(property.type)) return (a, b) => bucketText(a).localeCompare(bucketText(b));
  if (property.type === 'NUMBER') return (a, b) => Number(bucketText(a)) - Number(bucketText(b));
  // Other types keep first-seen order, which follows the view's sorts.
  return null;
}

/** Order buckets: option order for selects, time for dates, number for numbers, else first seen. */
function orderBuckets(buckets: Bucket[], property: DatabaseProperty | null): Bucket[] {
  const values = buckets.filter((b) => b.key.kind === 'value');
  // Array.prototype.sort is stable, so equal ranks keep first-seen order.
  const rest = buckets
    .filter((b) => b.key.kind !== 'value')
    .sort((a, b) => SPECIAL_RANK[a.key.kind] - SPECIAL_RANK[b.key.kind]);
  const compare = property ? valueComparator(property) : null;
  if (compare) values.sort(compare);
  return [...values, ...rest];
}

function assertAggregateOptions(options: ChartAggregateOptions): void {
  const { aggregation, valueProperty, maxGroups } = options;
  if (!Number.isInteger(maxGroups) || maxGroups < 1) {
    throw new RangeError(`maxGroups must be a positive integer, got ${maxGroups}`);
  }
  if (aggregation === 'count') return;
  if (!valueProperty) throw new Error(`Aggregation "${aggregation}" needs a value property`);
  if (valueProperty.type !== 'NUMBER') {
    throw new Error(
      `Aggregation "${aggregation}" needs a NUMBER property, got ${valueProperty.type}`
    );
  }
}

function addToBucket(buckets: Map<string, Bucket>, key: ChartGroupKey, n: number | null): void {
  const id = keyId(key);
  const bucket = buckets.get(id) ?? emptyBucket(key);
  buckets.set(id, bucket);
  bucket.rowCount += 1;
  if (n === null) return;
  bucket.sum += n;
  bucket.numericCount += 1;
}

function bucketRows(rows: readonly RowLike[], options: ChartAggregateOptions): Bucket[] {
  const { groupBy, valueProperty } = options;
  const buckets = new Map<string, Bucket>();
  for (const row of rows) {
    const keys: ChartGroupKey[] = groupBy ? keysForRow(row, groupBy) : [{ kind: 'all' }];
    const n = valueProperty ? numericValue(row, valueProperty) : null;
    for (const key of keys) addToBucket(buckets, key, n);
  }
  return [...buckets.values()];
}

/** Keep the largest groups (by aggregated size), fold the rest into "other", keep display order. */
function foldSmallGroups(
  ordered: Bucket[],
  maxGroups: number,
  aggregation: ChartAggregation
): Bucket[] {
  if (ordered.length <= maxGroups) return ordered;
  const size = (b: Bucket) => Math.abs(bucketValue(b, aggregation));
  const keep = new Set([...ordered].sort((a, b) => size(b) - size(a)).slice(0, maxGroups - 1));
  const other = emptyBucket({ kind: 'other' });
  for (const b of ordered.filter((x) => !keep.has(x))) {
    other.rowCount += b.rowCount;
    other.sum += b.sum;
    other.numericCount += b.numericCount;
  }
  return [...ordered.filter((b) => keep.has(b)), other];
}

/**
 * Group rows by a property and aggregate each group.
 * Rows arrive already filtered and sorted by the view.
 */
export function aggregateChartRows(
  rows: readonly RowLike[],
  options: ChartAggregateOptions
): ChartGroup[] {
  assertAggregateOptions(options);
  const ordered = orderBuckets(bucketRows(rows, options), options.groupBy);
  return foldSmallGroups(ordered, options.maxGroups, options.aggregation).map((b) => ({
    key: b.key,
    value: bucketValue(b, options.aggregation),
    rowCount: b.rowCount,
  }));
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function increment(map: Map<string, number>, day: string): void {
  map.set(day, (map.get(day) ?? 0) + 1);
}

interface DayEvents {
  opened: Map<string, number>;
  closed: Map<string, number>;
  first: string;
  last: string;
}

function widenRange(events: DayEvents, day: string): void {
  if (day < events.first) events.first = day;
  if (day > events.last) events.last = day;
}

/** Count rows opened and closed per day, and the day range they span (at least up to today). */
function countDayEvents(
  rows: readonly RowLike[],
  dateProperty: DatabaseProperty,
  today: string
): DayEvents {
  const events: DayEvents = { opened: new Map(), closed: new Map(), first: today, last: today };
  for (const row of rows) {
    const open = toUtcDay(row.createdAt) ?? today;
    increment(events.opened, open);
    widenRange(events, open);
    const close = toUtcDay(readChartCell(row, dateProperty));
    if (!close) continue;
    increment(events.closed, close);
    widenRange(events, close);
  }
  return events;
}

/**
 * Remaining open rows per UTC day. A row opens on the day it was created and
 * closes on the day in its date property; an empty date keeps it open.
 * The range runs from the first day seen to `today` (or the last close, if later).
 */
export function burndownSeries(
  rows: readonly RowLike[],
  dateProperty: DatabaseProperty,
  today: string
): BurndownPoint[] {
  if (!DATE_TYPES.has(dateProperty.type)) {
    throw new Error(`Burndown needs a date property, got ${dateProperty.type}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    throw new RangeError(`today must be YYYY-MM-DD, got ${today}`);
  }
  if (rows.length === 0) return [];

  const { opened, closed, first, last } = countDayEvents(rows, dateProperty, today);
  const points: BurndownPoint[] = [];
  let remaining = 0;
  for (let day = first; day <= last; day = addDays(day, 1)) {
    remaining += (opened.get(day) ?? 0) - (closed.get(day) ?? 0);
    points.push({ day, remaining });
  }
  return points.slice(-CHART_MAX_BURNDOWN_DAYS);
}
