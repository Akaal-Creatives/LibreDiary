import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

const locales = import.meta.glob<{ compare?: Record<string, string> }>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

const placeholders = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();

describe('compare screen translations', () => {
  it('covers the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))(
    '%s has every key, placeholder and plural form',
    (_path, messages) => {
      const group = messages.compare ?? {};
      expect(Object.keys(group).sort()).toEqual(Object.keys(enGB.compare).sort());
      for (const [key, value] of Object.entries(group)) {
        const english = enGB.compare[key as keyof typeof enGB.compare];
        expect(value, key).not.toBe('');
        expect(placeholders(value), key).toEqual(placeholders(english));
        expect(value.includes(' | '), key).toBe(english.includes(' | '));
      }
    }
  );

  it('uses no technical word in the English text', () => {
    expect(JSON.stringify(enGB.compare)).not.toMatch(/yjs|revision|lineage|conflict|merge|sync/i);
  });
});
