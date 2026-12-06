import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

type Messages = { heldCopy?: Record<string, string>; canvas?: Record<string, string> };

const locales = import.meta.glob<Messages>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

const placeholders = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();
const CANVAS_KEYS = ['itemsAdded', 'itemsDoubled'] as const;

describe('held copy translations', () => {
  it('cover the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))(
    '%s has every key, placeholder and plural form',
    (_path, messages) => {
      const group = messages.heldCopy ?? {};
      expect(Object.keys(group).sort()).toEqual(Object.keys(enGB.heldCopy).sort());
      const pairs: [string, string, string][] = [
        ...Object.entries(group).map(
          ([key, value]) =>
            [`heldCopy.${key}`, value, enGB.heldCopy[key as keyof typeof enGB.heldCopy]] as [
              string,
              string,
              string,
            ]
        ),
        ...CANVAS_KEYS.map(
          (key) =>
            [`canvas.${key}`, messages.canvas?.[key] ?? '', enGB.canvas[key]] as [
              string,
              string,
              string,
            ]
        ),
      ];
      for (const [key, value, english] of pairs) {
        expect(value, key).not.toBe('');
        expect(placeholders(value), key).toEqual(placeholders(english));
        expect(value.includes(' | '), key).toBe(english.includes(' | '));
      }
    }
  );

  it('uses no technical word in the English text', () => {
    const text = [
      ...Object.values(enGB.heldCopy),
      enGB.canvas.itemsAdded,
      enGB.canvas.itemsDoubled,
    ].join('\n');
    expect(text).not.toMatch(/yjs|revision|lineage|conflict|merge|sync|server|draft/i);
  });
});
