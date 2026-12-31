import { describe, it, expect } from 'vitest';
import enGB from '../../locales/en-GB.json';

const locales = import.meta.glob<{ auth?: { sessionUnknown?: string } }>(
  ['../../locales/*.json', '!../../locales/en-GB.json', '!../../locales/en-US.json'],
  { eager: true, import: 'default' }
);

describe('session check translations', () => {
  it('covers the 15 translated languages', () => {
    expect(Object.keys(locales)).toHaveLength(15);
  });

  it.each(Object.entries(locales))('%s has the notice, translated', (_path, messages) => {
    expect(messages.auth?.sessionUnknown).toBeTruthy();
    expect(messages.auth?.sessionUnknown).not.toBe(enGB.auth.sessionUnknown);
  });
});
