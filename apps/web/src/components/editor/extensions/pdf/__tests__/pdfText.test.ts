import { describe, it, expect } from 'vitest';
import { itemStarts, pageText, rangeMatches, rangePieces, toPageOffset } from '../pdfText';

// Text items as PDF.js gives them: words, spaces and an empty item at a line end
const items = ['The quick', ' ', 'brown fox', '', ' jumps over', ' the lazy dog.'];
const text = pageText(items);
const starts = itemStarts(items);

/** The text a range covers, built from its pieces only. */
function textOfPieces(start: number, end: number): string {
  return rangePieces(starts, start, end)
    .map((p) => items[p.index]!.slice(p.from, p.to))
    .join('');
}

describe('pdfText', () => {
  it('joins items with nothing between them', () => {
    expect(text).toBe('The quick brown fox jumps over the lazy dog.');
    expect(starts).toEqual([0, 9, 10, 19, 19, 30, 44]);
  });

  it('maps every range back to the same text', () => {
    for (let start = 0; start < text.length; start++) {
      for (let end = start + 1; end <= text.length; end++) {
        expect(textOfPieces(start, end)).toBe(text.slice(start, end));
      }
    }
  });

  it('maps a selection point to a page offset and back', () => {
    const start = toPageOffset(starts, 2, 0); // "brown"
    const end = toPageOffset(starts, 2, 5);
    expect(text.slice(start, end)).toBe('brown');
    expect(rangePieces(starts, start, end)).toEqual([{ index: 2, from: 0, to: 5 }]);
  });

  it('splits a range over several items and skips empty ones', () => {
    const start = text.indexOf('fox');
    const end = text.indexOf(' over');
    expect(rangePieces(starts, start, end)).toEqual([
      { index: 2, from: 6, to: 9 },
      { index: 4, from: 0, to: 6 },
    ]);
  });

  it.each([
    [-1, 3],
    [5, 5],
    [6, 2],
    [0, 45],
  ])('gives no pieces for the range [%i, %i)', (start, end) => {
    expect(rangePieces(starts, start, end)).toEqual([]);
  });

  it.each([
    [9, 0],
    [0, 10],
    [0, -1],
    [0, 1.5],
  ])('refuses the point item %i offset %d', (index, local) => {
    expect(() => toPageOffset(starts, index, local)).toThrow(RangeError);
  });

  it('notices when the text under a range has changed', () => {
    expect(rangeMatches(text, 4, 9, 'quick')).toBe(true);
    expect(rangeMatches('The slow brown fox', 4, 9, 'quick')).toBe(false);
  });
});
