import { describe, it, expect } from 'vitest';
import { isBase64OfSize } from '../key-share-format.js';

describe('isBase64OfSize', () => {
  it('takes base64 of the exact size', () => {
    expect(isBase64OfSize('AAAA', 3)).toBe(true);
    expect(isBase64OfSize('AAA=', 2)).toBe(true);
    expect(isBase64OfSize('AA==', 1)).toBe(true);
  });

  it.each([
    ['another size', 'AAAA', 2],
    ['no padding', 'AAA', 2],
    ['the URL alphabet', '_-_-', 3],
    ['spaces', 'AA A', 3],
    ['a line end', 'AAA\n', 3],
    ['stray bits', 'AAB=', 2],
    ['an empty text', '', 1],
  ])('refuses %s', (_name, text, size) => {
    expect(isBase64OfSize(text, size)).toBe(false);
  });
});
