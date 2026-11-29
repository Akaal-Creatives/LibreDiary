import { describe, it, expect } from 'vitest';
import {
  computeNextOccurrence,
  parseRecurrenceRule,
  formatRecurrenceRule,
} from '../recurrence-rule';

const utc = (iso: string) => new Date(`${iso}T09:30:00.000Z`);
const day = (d: Date) => d.toISOString().slice(0, 10);
const weekday = (d: Date) => ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][d.getUTCDay()];

function chain(rule: string, from: Date, count: number): Date[] {
  const out: Date[] = [];
  let at = from;
  for (let i = 0; i < count; i++) {
    at = computeNextOccurrence(rule, at);
    out.push(at);
  }
  return out;
}

describe('parseRecurrenceRule', () => {
  it('parses every supported part', () => {
    expect(parseRecurrenceRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=FR,MO,WE')).toEqual({
      freq: 'WEEKLY',
      interval: 2,
      byDay: [1, 3, 5],
      byMonthDay: null,
    });
    expect(parseRecurrenceRule('FREQ=MONTHLY;BYMONTHDAY=15,1').byMonthDay).toEqual([1, 15]);
  });

  it('accepts lower case and writes a canonical form', () => {
    const parsed = parseRecurrenceRule(' freq=weekly;byday=we,mo,mo ');
    expect(formatRecurrenceRule(parsed)).toBe('FREQ=WEEKLY;BYDAY=MO,WE');
  });

  it.each([
    ['empty', ''],
    ['no FREQ', 'INTERVAL=2'],
    ['unknown FREQ', 'FREQ=HOURLY'],
    ['unknown part', 'FREQ=DAILY;COUNT=3'],
    ['cron text', '0 9 * * 1'],
    ['duplicate part', 'FREQ=DAILY;FREQ=WEEKLY'],
    ['INTERVAL=0', 'FREQ=DAILY;INTERVAL=0'],
    ['INTERVAL too big', 'FREQ=DAILY;INTERVAL=366'],
    ['negative INTERVAL', 'FREQ=DAILY;INTERVAL=-1'],
    ['unknown day token', 'FREQ=WEEKLY;BYDAY=MO,XX'],
    ['ordinal day token', 'FREQ=WEEKLY;BYDAY=1MO'],
    ['empty BYDAY item', 'FREQ=WEEKLY;BYDAY=MO,,FR'],
    ['BYDAY on MONTHLY', 'FREQ=MONTHLY;BYDAY=MO'],
    ['BYMONTHDAY on WEEKLY', 'FREQ=WEEKLY;BYMONTHDAY=1'],
    ['BYMONTHDAY=0', 'FREQ=MONTHLY;BYMONTHDAY=0'],
    ['BYMONTHDAY=32', 'FREQ=MONTHLY;BYMONTHDAY=32'],
    ['trailing semicolon', 'FREQ=DAILY;'],
  ])('refuses %s', (_name, rule) => {
    expect(() => parseRecurrenceRule(rule)).toThrow('INVALID_RECURRENCE_RULE');
  });
});

describe('computeNextOccurrence', () => {
  it('keeps the old FREQ and INTERVAL behaviour', () => {
    const from = utc('2026-01-15');
    expect(day(computeNextOccurrence('FREQ=DAILY', from))).toBe('2026-01-16');
    expect(day(computeNextOccurrence('FREQ=WEEKLY;INTERVAL=2', from))).toBe('2026-01-29');
    expect(day(computeNextOccurrence('FREQ=MONTHLY;INTERVAL=3', from))).toBe('2026-04-15');
    expect(day(computeNextOccurrence('FREQ=YEARLY', from))).toBe('2027-01-15');
  });

  it('keeps the time of day', () => {
    const next = computeNextOccurrence('FREQ=WEEKLY;BYDAY=FR', utc('2026-11-30'));
    expect(next.toISOString()).toBe('2026-12-04T09:30:00.000Z');
  });

  it('weekly Mon/Wed/Fri gives only those days', () => {
    // 30/11/2026 is a Monday
    const dates = chain('FREQ=WEEKLY;BYDAY=MO,WE,FR', utc('2026-11-30'), 9);
    expect(dates.map(day)).toEqual([
      '2026-12-02',
      '2026-12-04',
      '2026-12-07',
      '2026-12-09',
      '2026-12-11',
      '2026-12-14',
      '2026-12-16',
      '2026-12-18',
      '2026-12-21',
    ]);
    expect(new Set(dates.map(weekday))).toEqual(new Set(['MO', 'WE', 'FR']));
  });

  it('weekly Mon/Wed/Fri from a Saturday starts on the Monday', () => {
    expect(day(computeNextOccurrence('FREQ=WEEKLY;BYDAY=MO,WE,FR', utc('2026-12-05')))).toBe(
      '2026-12-07'
    );
  });

  it('every 2 weeks on Mon and Thu skips the week in between', () => {
    const dates = chain('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH', utc('2026-11-30'), 4);
    expect(dates.map(day)).toEqual(['2026-12-03', '2026-12-14', '2026-12-17', '2026-12-28']);
  });

  it('daily on weekdays skips the weekend', () => {
    // 04/12/2026 is a Friday
    const dates = chain('FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR', utc('2026-12-04'), 3);
    expect(dates.map(day)).toEqual(['2026-12-07', '2026-12-08', '2026-12-09']);
  });

  it('refuses a daily rule that can never match from this date', () => {
    // A Tuesday plus multiples of 7 days is always a Tuesday
    expect(() =>
      computeNextOccurrence('FREQ=DAILY;INTERVAL=7;BYDAY=MO', utc('2026-12-01'))
    ).toThrow('INVALID_RECURRENCE_RULE');
  });

  it('monthly on the 1st and 15th', () => {
    const dates = chain('FREQ=MONTHLY;BYMONTHDAY=1,15', utc('2026-11-20'), 4);
    expect(dates.map(day)).toEqual(['2026-12-01', '2026-12-15', '2027-01-01', '2027-01-15']);
  });

  it('BYMONTHDAY=31 skips months that do not have a 31st', () => {
    const dates = chain('FREQ=MONTHLY;BYMONTHDAY=31', utc('2027-01-31'), 3);
    expect(dates.map(day)).toEqual(['2027-03-31', '2027-05-31', '2027-07-31']);
  });

  it('BYMONTHDAY=29 finds 29/02 only in a leap year', () => {
    expect(day(computeNextOccurrence('FREQ=MONTHLY;BYMONTHDAY=29', utc('2028-01-29')))).toBe(
      '2028-02-29'
    );
    expect(day(computeNextOccurrence('FREQ=MONTHLY;BYMONTHDAY=29', utc('2027-01-29')))).toBe(
      '2027-03-29'
    );
  });

  it('refuses a bad rule and a bad date', () => {
    expect(() => computeNextOccurrence('FREQ=DAILY;BYSETPOS=1', utc('2026-12-01'))).toThrow(
      'INVALID_RECURRENCE_RULE'
    );
    expect(() => computeNextOccurrence('FREQ=DAILY', new Date('nope'))).toThrow();
  });
});
