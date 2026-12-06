import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { annotationSchema } from '@librediary/shared';
import { uniteDocs, uniteMaps, CANVAS_COPY_OFFSET } from '../unite-maps';

const sticky = (id: string, x = 10, y = 20, text = 'a') => ({
  id,
  type: 'sticky',
  x,
  y,
  width: 180,
  height: 140,
  text,
});

const note = (id: string, text = 'hello') =>
  JSON.stringify({
    id,
    type: 'text',
    createdAt: '2026-12-06T10:00:00.000Z',
    x: 0.1,
    y: 0.2,
    text,
    fontSize: 14,
    fill: '#ff0000',
    stroke: '#ff0000',
    strokeWidth: 2,
    opacity: 1,
    createdBy: 'u1',
    v: 2,
  });

describe('uniteMaps', () => {
  it('adds an entry that only the held copy has', () => {
    const live = new Map<string, unknown>([['a', sticky('a')]]);
    const held = new Map<string, unknown>([['b', sticky('b')]]);
    const result = uniteMaps(live, held, 'canvas');
    expect(result.add).toEqual([['b', sticky('b')]]);
    expect(result.doubled).toBe(0);
  });

  it('keeps an equal entry once', () => {
    const live = new Map<string, unknown>([['a', sticky('a')]]);
    const held = new Map<string, unknown>([['a', sticky('a')]]);
    expect(uniteMaps(live, held, 'canvas')).toEqual({ add: [], doubled: 0 });
  });

  it('keeps both when the same key has two values, with a new id and an offset on a canvas', () => {
    const live = new Map<string, unknown>([['a', sticky('a', 10, 20, 'live')]]);
    const held = new Map<string, unknown>([['a', sticky('a', 10, 20, 'device')]]);
    const { add, doubled } = uniteMaps(live, held, 'canvas');
    expect(doubled).toBe(1);
    expect(add).toHaveLength(1);
    const [key, value] = add[0] as [string, ReturnType<typeof sticky>];
    expect(key).not.toBe('a');
    expect(value.id).toBe(key);
    expect(value.text).toBe('device');
    expect(value.x).toBe(10 + CANVAS_COPY_OFFSET);
    expect(value.y).toBe(20 + CANVAS_COPY_OFFSET);
  });

  it('moves the end point of a doubled arrow with the element', () => {
    const live = new Map<string, unknown>([['a', { ...sticky('a'), type: 'arrow', x2: 5, y2: 6 }]]);
    const held = new Map<string, unknown>([
      ['a', { ...sticky('a', 99), type: 'arrow', x2: 5, y2: 6 }],
    ]);
    const value = uniteMaps(live, held, 'canvas').add[0]![1] as { x2: number; y2: number };
    expect(value.x2).toBe(5 + CANVAS_COPY_OFFSET);
    expect(value.y2).toBe(6 + CANVAS_COPY_OFFSET);
  });

  it('removes nothing because the other copy lacks an entry', () => {
    const live = new Map<string, unknown>([['a', sticky('a')]]);
    const held = new Map<string, unknown>();
    expect(uniteMaps(live, held, 'canvas')).toEqual({ add: [], doubled: 0 });
  });

  it('doubles an annotation under the same target, and the copy passes the schema', () => {
    const live = new Map<string, unknown>([['img.png|n1', note('n1', 'live')]]);
    const held = new Map<string, unknown>([['img.png|n1', note('n1', 'device')]]);
    const { add, doubled } = uniteMaps(live, held, 'annotation');
    expect(doubled).toBe(1);
    const [key, value] = add[0] as [string, string];
    expect(key.startsWith('img.png|')).toBe(true);
    expect(key.slice('img.png|'.length)).not.toContain('|');
    const parsed = annotationSchema.safeParse(JSON.parse(value));
    expect(parsed.success).toBe(true);
    expect(JSON.parse(value).id).toBe(key.slice('img.png|'.length));
    expect(JSON.parse(value).text).toBe('device');
  });

  it('keeps an entry that cannot be read, unchanged, rather than dropping it', () => {
    const live = new Map<string, unknown>([['t|x', 'not json']]);
    const held = new Map<string, unknown>([['t|x', 'other, not json']]);
    const { add } = uniteMaps(live, held, 'annotation');
    expect(add).toHaveLength(1);
    expect(add[0]![1]).toBe('other, not json');
  });

  it('is idempotent: a second union adds nothing', () => {
    const live = new Map<string, unknown>([['a', sticky('a', 1, 1, 'live')]]);
    const held = new Map<string, unknown>([
      ['a', sticky('a', 1, 1, 'device')],
      ['b', sticky('b')],
    ]);
    const first = uniteMaps(live, held, 'canvas');
    for (const [key, value] of first.add) live.set(key, value);
    expect(uniteMaps(live, held, 'canvas')).toEqual({ add: [], doubled: 0 });
  });

  it('does not double again when the member moved the copy that was added', () => {
    const live = new Map<string, unknown>([['a', sticky('a', 1, 1, 'live')]]);
    const held = new Map<string, unknown>([['a', sticky('a', 1, 1, 'device')]]);
    const first = uniteMaps(live, held, 'canvas');
    const [key, value] = first.add[0] as [string, ReturnType<typeof sticky>];
    live.set(key, { ...value, x: 500 });
    expect(uniteMaps(live, held, 'canvas').add).toEqual([]);
  });

  it('property: every held entry is in the result, and the union is idempotent', () => {
    // A small seeded generator keeps the test repeatable
    let seed = 20261206;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const pick = (n: number) => Math.floor(next() * n);
    const make = () => {
      const map = new Map<string, unknown>();
      for (let i = 0, count = pick(8); i < count; i++) {
        const id = `e${pick(6)}`;
        map.set(id, sticky(id, pick(3), pick(3), `t${pick(3)}`));
      }
      return map;
    };
    for (let round = 0; round < 300; round++) {
      const live = make();
      const held = make();
      const before = new Map(live);
      const first = uniteMaps(live, held, 'canvas');
      for (const [key, value] of first.add) live.set(key, value);
      // Nothing of the live copy was changed or removed
      for (const [key, value] of before) expect(live.get(key)).toEqual(value);
      // Every held entry is on the page: as it was, or as a doubled copy
      for (const [key, value] of held) {
        const asIs = JSON.stringify(live.get(key)) === JSON.stringify(value);
        const doubledCopy = [...live.entries()].some(
          ([k, v]) =>
            k !== key && (v as { text?: string }).text === (value as { text?: string }).text
        );
        expect(asIs || doubledCopy).toBe(true);
      }
      expect(uniteMaps(live, held, 'canvas')).toEqual({ add: [], doubled: 0 });
    }
  });
});

describe('uniteDocs', () => {
  it('adds canvas elements and annotations in one transaction and reports the counts', () => {
    const live = new Y.Doc();
    const held = new Y.Doc();
    live.getMap('canvas-elements').set('a', sticky('a', 1, 1, 'live'));
    held.getMap('canvas-elements').set('a', sticky('a', 1, 1, 'device'));
    held.getMap('canvas-elements').set('b', sticky('b'));
    held.getMap('annotations').set('img.png|n1', note('n1'));
    let transactions = 0;
    live.on('afterTransaction', () => transactions++);
    const result = uniteDocs(live, held);
    expect(result).toEqual({ added: 3, doubled: 1 });
    expect(transactions).toBe(1);
    expect(live.getMap('canvas-elements').size).toBe(3);
    expect(live.getMap('annotations').size).toBe(1);
    expect(uniteDocs(live, held)).toEqual({ added: 0, doubled: 0 });
  });
});
