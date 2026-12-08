import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

type Messages = { offlineMerge?: Record<string, string> };

const locales = import.meta.glob<Messages>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

describe('offline merge translations', () => {
  it('cover the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))('%s has every key, with text', (_path, messages) => {
    const group = messages.offlineMerge ?? {};
    expect(Object.keys(group).sort()).toEqual(Object.keys(enGB.offlineMerge).sort());
    for (const [key, value] of Object.entries(group)) expect(value, key).not.toBe('');
  });

  it('uses no technical word in the English text', () => {
    const text = Object.values(enGB.offlineMerge).join('\n');
    expect(text).not.toMatch(/yjs|revision|lineage|conflict|merge|sync|server|draft|base/i);
  });
});
