import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

const locales = import.meta.glob<{ canvas?: Record<string, string> }>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

const placeholders = (text: string) => text.match(/\{\w+\}/g) ?? [];

describe('canvas translations', () => {
  it('covers the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))('%s has every key and placeholder', (_path, messages) => {
    const group = messages.canvas ?? {};
    expect(Object.keys(group).sort()).toEqual(Object.keys(enGB.canvas).sort());
    for (const [key, value] of Object.entries(group)) {
      expect(value, key).not.toBe('');
      expect(placeholders(value), key).toEqual(
        placeholders(enGB.canvas[key as keyof typeof enGB.canvas])
      );
    }
  });
});
