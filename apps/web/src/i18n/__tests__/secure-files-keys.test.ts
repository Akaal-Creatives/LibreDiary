import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

const locales = import.meta.glob<{ secureFiles?: Record<string, string> }>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

describe('secure file translations', () => {
  it('covers the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))('%s has every key, translated', (_path, messages) => {
    const group = messages.secureFiles ?? {};
    expect(Object.keys(group).sort()).toEqual(Object.keys(enGB.secureFiles).sort());
    for (const [key, value] of Object.entries(group)) {
      expect(value, key).not.toBe('');
      expect(value, key).not.toBe(enGB.secureFiles[key as keyof typeof enGB.secureFiles]);
    }
  });
});
