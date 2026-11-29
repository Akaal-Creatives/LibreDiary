import { describe, it, expect } from 'vitest';
import { migrateLegacyAnnotation, toAbsolute, toRelative } from '../annotationCoords';
import type { Annotation } from '../types';

const base = {
  stroke: '#000000',
  strokeWidth: 4,
  opacity: 1,
  createdBy: 'u',
  createdAt: '2026-11-29T00:00:00.000Z',
};

const fixtures: Annotation[] = [
  { ...base, id: 'f', type: 'freehand', x: 0, y: 0, points: [10, 20, 300, 150] },
  { ...base, id: 'r', type: 'rectangle', x: 40, y: 30, width: 200, height: 100, fill: '#fff' },
  { ...base, id: 'e', type: 'ellipse', x: 400, y: 300, radiusX: 80, radiusY: 40, fill: '#fff' },
  { ...base, id: 'a', type: 'arrow', x: 0, y: 0, points: [0, 0, 800, 600] },
  { ...base, id: 't', type: 'text', x: 5, y: 6, text: 'Hi', fontSize: 16, fill: '#000' },
  { ...base, id: 'p', type: 'pin', x: 100, y: 200, comment: '', pinNumber: 1 },
];

const PAGE = { width: 800, height: 600 };

function close(actual: Annotation, expected: Record<string, unknown>) {
  for (const [key, value] of Object.entries(expected)) {
    const got = (actual as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      (value as number[]).forEach((n, i) => expect((got as number[])[i]).toBeCloseTo(n, 9));
    } else if (typeof value === 'number') {
      expect(got).toBeCloseTo(value, 9);
    } else {
      expect(got).toEqual(value);
    }
  }
}

describe('annotation coordinates', () => {
  it('stores fractions of the surface size with a version marker', () => {
    const rel = toRelative(fixtures[1]!, PAGE);
    close(rel, { x: 0.05, y: 0.05, width: 0.25, height: 1 / 6, strokeWidth: 0.005, v: 2 });
  });

  it.each(fixtures.map((f) => [f.type, f] as const))(
    'round-trips a %s annotation at the same size',
    (_type, ann) => {
      close(toAbsolute(toRelative(ann, PAGE), PAGE), ann as unknown as Record<string, unknown>);
    }
  );

  it.each([0.5, 1, 1.5, 2, 3])('keeps a drawing aligned with the page at zoom %s', (zoom) => {
    const zoomed = { width: PAGE.width * zoom, height: PAGE.height * zoom };
    for (const ann of fixtures) {
      const shown = toAbsolute(toRelative(ann, PAGE), zoomed);
      close(shown, { x: ann.x * zoom, y: ann.y * zoom, strokeWidth: ann.strokeWidth * zoom });
      if (ann.type === 'freehand' || ann.type === 'arrow') {
        close(shown, { points: ann.points.map((p) => p * zoom) });
      }
      if (ann.type === 'rectangle')
        close(shown, { width: ann.width * zoom, height: ann.height * zoom });
      if (ann.type === 'ellipse')
        close(shown, { radiusX: ann.radiusX * zoom, radiusY: ann.radiusY * zoom });
      if (ann.type === 'text') close(shown, { fontSize: ann.fontSize * zoom });
    }
  });

  it('scales x and y separately when the aspect ratio differs', () => {
    const rel = toRelative(fixtures[0]!, PAGE);
    const shown = toAbsolute(rel, { width: 400, height: 600 });
    close(shown, { points: [5, 20, 150, 150] });
  });

  it('does not keep the version marker on drawn (pixel) annotations', () => {
    expect(toAbsolute(toRelative(fixtures[0]!, PAGE), PAGE).v).toBeUndefined();
  });

  it('refuses to draw an entry that is still in legacy pixels', () => {
    expect(() => toAbsolute(fixtures[0]!, PAGE)).toThrow(/migrate/);
  });

  it.each([
    [0, 600],
    [800, 0],
    [-1, 600],
    [Number.NaN, 600],
  ])('refuses a surface of %s x %s', (width, height) => {
    expect(() => toRelative(fixtures[0]!, { width, height })).toThrow(/positive/);
  });

  it('migrates legacy entries and leaves relative ones unchanged', () => {
    const rel = toRelative(fixtures[2]!, PAGE);
    expect(migrateLegacyAnnotation(rel, PAGE)).toBe(rel);
    close(migrateLegacyAnnotation(fixtures[2]!, PAGE), { x: 0.5, y: 0.5, v: 2 });
  });
});
