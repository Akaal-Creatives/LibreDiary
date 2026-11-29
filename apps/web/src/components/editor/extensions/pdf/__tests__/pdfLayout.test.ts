import { describe, it, expect } from 'vitest';
import {
  PAGE_GAP,
  clampZoom,
  currentPage,
  layoutPages,
  nextZoom,
  pageScale,
  pagesToRender,
  parsePageInput,
  totalHeight,
} from '../pdfLayout';

const A4 = { width: 595, height: 842 };
const pages = (n: number) => Array.from({ length: n }, () => A4);

describe('pdfLayout', () => {
  it('fits the widest page to the column at zoom 1 and scales with zoom', () => {
    expect(pageScale(1, 595, 595)).toBe(1);
    expect(pageScale(2, 595, 595)).toBe(2);
    expect(pageScale(1, 0, 595)).toBe(0);
  });

  it('clamps zoom and steps through the zoom levels', () => {
    expect(clampZoom(10)).toBe(3);
    expect(clampZoom(0.1)).toBe(0.5);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(nextZoom(1, 1)).toBe(1.25);
    expect(nextZoom(1, -1)).toBe(0.75);
    expect(nextZoom(3, 1)).toBe(3);
    expect(nextZoom(0.5, -1)).toBe(0.5);
    expect(nextZoom(1.1, 1)).toBe(1.25);
  });

  it('stacks pages with a gap', () => {
    const slots = layoutPages(pages(3), 1);
    expect(slots.map((s) => s.top)).toEqual([0, 842 + PAGE_GAP, 2 * (842 + PAGE_GAP)]);
    expect(totalHeight(slots)).toBe(3 * 842 + 2 * PAGE_GAP);
    expect(totalHeight([])).toBe(0);
  });

  it('renders only the visible pages of a 200-page PDF, plus overscan', () => {
    const slots = layoutPages(pages(200), 1);
    const top = pagesToRender(slots, 0, 800);
    expect(top).toEqual([1, 2]);

    const middle = slots[99]!.top; // page 100 at the top of the window
    const shown = pagesToRender(slots, middle, 800);
    expect(shown).toEqual([99, 100, 101]);
    expect(shown.length).toBeLessThan(200);

    const end = totalHeight(slots) - 800;
    expect(pagesToRender(slots, end, 800)).toEqual([199, 200]);
  });

  it('renders more pages at low zoom, still not all of them', () => {
    const slots = layoutPages(pages(200), 0.25);
    const shown = pagesToRender(slots, 0, 800);
    expect(shown.length).toBeGreaterThan(2);
    expect(shown.length).toBeLessThan(10);
  });

  it('renders nothing with no pages or no window', () => {
    expect(pagesToRender([], 0, 800)).toEqual([]);
    expect(pagesToRender(layoutPages(pages(5), 1), 0, 0)).toEqual([]);
  });

  it('finds the current page', () => {
    const slots = layoutPages(pages(10), 1);
    expect(currentPage(slots, 0, 900)).toBe(1);
    expect(currentPage(slots, slots[4]!.top, 900)).toBe(5);
    expect(currentPage([], 0, 900)).toBe(1);
  });

  it.each([
    ['1', 1],
    [' 7 ', 7],
    ['10', 10],
    ['0', null],
    ['11', null],
    ['-1', null],
    ['2.5', null],
    ['abc', null],
    ['', null],
  ])('parses page input %j', (value, expected) => {
    expect(parsePageInput(value, 10)).toBe(expected);
  });
});
