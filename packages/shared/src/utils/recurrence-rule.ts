/**
 * A small RRULE subset for recurring database rows.
 *
 * Supported parts: FREQ (DAILY, WEEKLY, MONTHLY, YEARLY), INTERVAL (1-365),
 * BYDAY (DAILY and WEEKLY only, e.g. MO,WE,FR) and BYMONTHDAY (MONTHLY only,
 * 1-31). Any other part is refused, so a stored rule always means what the
 * scheduler does with it. The rrule package was not used: its last release
 * is from 2023.
 *
 * All dates are UTC. The time of day of `from` is kept.
 */

export const RECURRENCE_FREQS = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const;
export type RecurrenceFreq = (typeof RECURRENCE_FREQS)[number];

/** Index matches Date.getUTCDay(): 0 = Sunday. */
const WEEKDAY_TOKENS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

const MAX_INTERVAL = 365;
const DAY_MS = 86_400_000;

export interface ParsedRecurrenceRule {
  freq: RecurrenceFreq;
  interval: number;
  /** Sorted weekday numbers (0 = Sunday), or null when BYDAY is absent. */
  byDay: number[] | null;
  /** Sorted days of the month (1-31), or null when BYMONTHDAY is absent. */
  byMonthDay: number[] | null;
}

function invalid(): never {
  throw new Error('INVALID_RECURRENCE_RULE');
}

function isFreq(value: string): value is RecurrenceFreq {
  return (RECURRENCE_FREQS as readonly string[]).includes(value);
}

function parseList<T>(value: string, parseItem: (item: string) => T): T[] {
  const items = value.split(',');
  if (items.some((i) => i === '')) invalid();
  return items.map(parseItem);
}

const ALLOWED_PARTS = ['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY'];

/** Split "KEY=VALUE;KEY=VALUE" into a map. Refuses bad syntax, duplicates and unknown keys. */
function splitParts(normalised: string): Map<string, string> {
  const parts = new Map<string, string>();
  for (const part of normalised.split(';')) {
    const match = /^([A-Z]+)=([A-Z0-9,]+)$/.exec(part);
    const key = match?.[1];
    const value = match?.[2];
    if (!key || !value || parts.has(key) || !ALLOWED_PARTS.includes(key)) invalid();
    parts.set(key, value);
  }
  return parts;
}

function parseInterval(raw: string | undefined): number {
  if (raw === undefined) return 1;
  if (!/^\d{1,3}$/.test(raw)) invalid();
  const interval = Number(raw);
  if (interval < 1 || interval > MAX_INTERVAL) invalid();
  return interval;
}

function parseByDay(raw: string | undefined, freq: RecurrenceFreq): number[] | null {
  if (raw === undefined) return null;
  if (freq !== 'DAILY' && freq !== 'WEEKLY') invalid();
  const days = parseList(raw, (token) => {
    const index = (WEEKDAY_TOKENS as readonly string[]).indexOf(token);
    if (index === -1) invalid();
    return index;
  });
  return [...new Set(days)].sort((a, b) => a - b);
}

function parseByMonthDay(raw: string | undefined, freq: RecurrenceFreq): number[] | null {
  if (raw === undefined) return null;
  if (freq !== 'MONTHLY') invalid();
  const days = parseList(raw, (token) => {
    const day = /^\d{1,2}$/.test(token) ? Number(token) : 0;
    if (day < 1 || day > 31) invalid();
    return day;
  });
  return [...new Set(days)].sort((a, b) => a - b);
}

/**
 * Parse and validate a rule. Case does not matter. Throws
 * INVALID_RECURRENCE_RULE for anything outside the supported subset.
 */
export function parseRecurrenceRule(rule: string): ParsedRecurrenceRule {
  const normalised = rule.trim().toUpperCase();
  if (!normalised) invalid();

  const parts = splitParts(normalised);
  const freq = parts.get('FREQ');
  if (!freq || !isFreq(freq)) invalid();

  return {
    freq,
    interval: parseInterval(parts.get('INTERVAL')),
    byDay: parseByDay(parts.get('BYDAY'), freq),
    byMonthDay: parseByMonthDay(parts.get('BYMONTHDAY'), freq),
  };
}

/** Canonical text form of a rule, e.g. "FREQ=WEEKLY;BYDAY=MO,WE,FR". */
export function formatRecurrenceRule(parsed: ParsedRecurrenceRule): string {
  const parts = [`FREQ=${parsed.freq}`];
  if (parsed.interval !== 1) parts.push(`INTERVAL=${parsed.interval}`);
  if (parsed.byDay) parts.push(`BYDAY=${parsed.byDay.map((d) => WEEKDAY_TOKENS[d]).join(',')}`);
  if (parsed.byMonthDay) parts.push(`BYMONTHDAY=${parsed.byMonthDay.join(',')}`);
  return parts.join(';');
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** Week number counted from Monday 29/12/1969 (weeks start on Monday). */
function mondayWeekIndex(date: Date): number {
  const epochDay = Math.floor(date.getTime() / DAY_MS);
  return Math.floor((epochDay + 3) / 7);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function nextDaily(from: Date, interval: number, byDay: number[] | null): Date {
  if (!byDay) return addDays(from, interval);
  // The weekday pattern repeats after at most 7 steps
  for (let step = 1; step <= 7; step++) {
    const candidate = addDays(from, step * interval);
    if (byDay.includes(candidate.getUTCDay())) return candidate;
  }
  // e.g. FREQ=DAILY;INTERVAL=7;BYDAY=MO from a Tuesday never matches
  return invalid();
}

function nextWeekly(from: Date, interval: number, byDay: number[] | null): Date {
  if (!byDay) return addDays(from, 7 * interval);
  const fromWeek = mondayWeekIndex(from);
  for (let offset = 1; offset <= 7 * (interval + 1); offset++) {
    const candidate = addDays(from, offset);
    if (!byDay.includes(candidate.getUTCDay())) continue;
    const weekGap = mondayWeekIndex(candidate) - fromWeek;
    // Later in the same week, or the first matching day "interval" weeks on
    if (weekGap === 0 || weekGap === interval) return candidate;
  }
  throw new Error('Unreachable: a weekly BYDAY rule always matches within interval + 1 weeks');
}

function nextMonthly(from: Date, interval: number, byMonthDay: number[] | null): Date {
  if (!byMonthDay) {
    const next = new Date(from);
    next.setUTCMonth(next.getUTCMonth() + interval);
    return next;
  }

  const year = from.getUTCFullYear();
  const month = from.getUTCMonth();
  const withDay = (y: number, m: number, d: number) =>
    new Date(
      Date.UTC(
        y,
        m,
        d,
        from.getUTCHours(),
        from.getUTCMinutes(),
        from.getUTCSeconds(),
        from.getUTCMilliseconds()
      )
    );

  // A later day in the same month
  const sameMonth = byMonthDay.find((d) => d > from.getUTCDate() && d <= daysInMonth(year, month));
  if (sameMonth !== undefined) return withDay(year, month, sameMonth);

  // As in RFC 5545, a month that does not have the day is skipped
  // (BYMONTHDAY=31 skips February, April, June, September and November)
  for (let step = 1; step <= 48; step++) {
    const target = new Date(Date.UTC(year, month + step * interval, 1));
    const ty = target.getUTCFullYear();
    const tm = target.getUTCMonth();
    const day = byMonthDay.find((d) => d <= daysInMonth(ty, tm));
    if (day !== undefined) return withDay(ty, tm, day);
  }
  // e.g. FREQ=MONTHLY;INTERVAL=12;BYMONTHDAY=30 from February
  return invalid();
}

/**
 * The first occurrence strictly after `from`. Throws INVALID_RECURRENCE_RULE
 * for a bad rule or a rule that can never match from this date.
 */
export function computeNextOccurrence(rule: string, from: Date): Date {
  if (Number.isNaN(from.getTime())) throw new Error('computeNextOccurrence: invalid from date');
  const { freq, interval, byDay, byMonthDay } = parseRecurrenceRule(rule);

  switch (freq) {
    case 'DAILY':
      return nextDaily(from, interval, byDay);
    case 'WEEKLY':
      return nextWeekly(from, interval, byDay);
    case 'MONTHLY':
      return nextMonthly(from, interval, byMonthDay);
    case 'YEARLY': {
      const next = new Date(from);
      next.setUTCFullYear(next.getUTCFullYear() + interval);
      return next;
    }
    default: {
      const unhandled: never = freq;
      throw new Error(`Unhandled recurrence frequency: ${String(unhandled)}`);
    }
  }
}
