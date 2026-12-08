import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

const locales = import.meta.glob<{ recoveryKey?: Record<string, string> }>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

const placeholders = (text: string) => text.match(/\{\w+\}/g) ?? [];
const base = (enGB as { recoveryKey?: Record<string, string> }).recoveryKey ?? {};

describe('recovery key translations', () => {
  it('has the recovery key block in the base locale', () => {
    expect(Object.keys(base).length).toBeGreaterThan(0);
  });

  it('covers the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))(
    '%s has every key, translated, with its placeholders',
    (_path, messages) => {
      const group = messages.recoveryKey ?? {};
      expect(Object.keys(group).sort()).toEqual(Object.keys(base).sort());
      for (const [key, value] of Object.entries(group)) {
        expect(value, key).not.toBe('');
        expect(placeholders(value), key).toEqual(placeholders(base[key] ?? ''));
        // Short words such as "OK" may match; every sentence must be translated
        if ((base[key] ?? '').length > 12) expect(value, key).not.toBe(base[key]);
      }
    }
  );
});
