import { describe, it, expect, vi, afterEach } from 'vitest';
import { formatEditedAt } from '../editedAt';

describe('formatEditedAt', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['2026-12-06T11:59:30Z', 'just now'],
    ['2026-12-06T11:59:00Z', '1 minute ago'],
    ['2026-12-06T10:00:00Z', '2 hours ago'],
  ])('describes %s as %s', (date, expected) => {
    vi.useFakeTimers({ now: new Date('2026-12-06T12:00:00Z') });

    expect(formatEditedAt(date)).toBe(expected);
  });
});
