import { describe, it, expect } from 'vitest';
import {
  blockText,
  compareItems,
  differencesOf,
  inlineDiff,
  leftOutBy,
  resolveChoices,
  shortcutChoices,
  wordCount,
  type Choice,
} from '../compare-blocks';

const para = (text: string) =>
  JSON.stringify({ type: 'paragraph', content: [{ type: 'text', text }] });

describe('compareItems', () => {
  it('lists the same runs and the differences in page order', () => {
    const items = compareItems(
      [para('a'), para('b'), para('c')],
      [para('a'), para('X'), para('c')]
    );
    expect(items.map((item) => item.kind)).toEqual(['same', 'difference', 'same']);
    expect(differencesOf(items)).toEqual([
      { kind: 'difference', id: 0, first: [para('b')], second: [para('X')] },
    ]);
  });

  it('gives no difference for equal lists', () => {
    expect(differencesOf(compareItems([para('a')], [para('a')]))).toEqual([]);
  });
});

describe('resolveChoices', () => {
  const first = [para('a'), para('b'), para('c'), para('d')];
  const second = [para('a'), para('X'), para('c'), para('Y'), para('Z')];
  const items = compareItems(first, second);

  it('keeps the blocks that were chosen, and every unchanged block once', () => {
    const choices: Choice[] = ['second', 'both'];
    expect(resolveChoices(items, choices)).toEqual([
      para('a'),
      para('X'),
      para('c'),
      para('d'),
      para('Y'),
      para('Z'),
    ]);
    expect(resolveChoices(items, ['first', 'first'])).toEqual(first);
    expect(resolveChoices(items, ['second', 'second'])).toEqual(second);
  });

  it('puts the first side above the second for both', () => {
    const only = compareItems([para('b')], [para('X')]);
    expect(resolveChoices(only, ['both'])).toEqual([para('b'), para('X')]);
  });

  it('refuses a result while a difference has no choice', () => {
    expect(() => resolveChoices(items, ['first', null])).toThrow(/no choice/);
    expect(() => resolveChoices(items, ['first'])).toThrow(/no choice/);
  });

  it('builds the choices of the whole-page shortcuts', () => {
    expect(shortcutChoices(items, 'first')).toEqual(['first', 'first']);
    expect(shortcutChoices(items, 'second')).toEqual(['second', 'second']);
    expect(shortcutChoices(items, 'both')).toEqual(['both', 'both']);
  });

  it('counts the blocks that a shortcut leaves out', () => {
    expect(leftOutBy(items, 'first')).toBe(3);
    expect(leftOutBy(items, 'second')).toBe(2);
    expect(leftOutBy(items, 'both')).toBe(0);
  });
});

describe('text of blocks', () => {
  it('reads the text of nested blocks, and nothing of a block that cannot be read', () => {
    const list = JSON.stringify({
      type: 'bulletList',
      content: [{ type: 'listItem', content: [JSON.parse(para('one two'))] }],
    });
    expect(blockText(list)).toBe('one two');
    expect(blockText('not json')).toBe('');
  });

  it('counts words', () => {
    expect(wordCount([para('one two three'), para('four')])).toBe(4);
    expect(wordCount([])).toBe(0);
  });
});

describe('inlineDiff', () => {
  it('marks the words that only one side has', () => {
    const { first, second } = inlineDiff('the red cat sat', 'the blue cat sat')!;
    expect(first.filter((part) => part.only).map((part) => part.text)).toEqual(['red']);
    expect(second.filter((part) => part.only).map((part) => part.text)).toEqual(['blue']);
    expect(first.map((part) => part.text).join('')).toBe('the red cat sat');
  });

  it('gives up on very long texts rather than freeze', () => {
    const long = Array.from({ length: 5000 }, (_, i) => `w${i}`).join(' ');
    expect(inlineDiff(long, `${long} x`)).toBeNull();
  });
});

describe('very large pages', () => {
  it('gives one coarse difference rather than freeze, and keeps the shared start and end', () => {
    const many = Array.from({ length: 2500 }, (_, i) => para(`line ${i}`));
    const first = [para('start'), ...many, para('end')];
    const second = [para('start'), ...many.map((_, i) => para(`other ${i}`)), para('end')];
    const started = Date.now();
    const items = compareItems(first, second);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(differencesOf(items)).toHaveLength(1);
    expect(items[0]).toEqual({ kind: 'same', blocks: [para('start')] });
    expect(resolveChoices(items, ['second'])).toEqual(second);
  });
});
