/**
 * The union of the two shared maps of a page that exist only in Yjs: the canvas elements
 * and the annotations (decision D-25). It runs on a held copy and the live page. An entry
 * that only one copy has is added. An equal entry is kept once. An entry with the same key
 * and a different value is kept twice: the copy from the device gets a new id, and on a
 * canvas a small offset. Nothing is removed because the other copy lacks it: with no base,
 * a missing entry is no proof of a deletion.
 *
 * The new id comes from the key and the value, so that a second run finds the copy it made
 * and adds nothing.
 */
import type * as Y from 'yjs';

export type UniteKind = 'canvas' | 'annotation';

export interface UniteResult {
  /** The entries to add: key and value. */
  add: [string, unknown][];
  /** How many of them are second forms of an entry that the live page holds in another form. */
  doubled: number;
}

/** The distance that a second form on a canvas is moved, so that it does not hide the first. */
export const CANVAS_COPY_OFFSET = 24;

export const CANVAS_MAP = 'canvas-elements';
/** The flat maps of drawn and written marks, each keyed "target|id": annotations, PDF highlights and margin notes. */
export const ANNOTATION_MAPS = ['annotations', 'pdfHighlights', 'pdfMarginNotes'] as const;

const ID_SEPARATOR = '|';
const MAX_ID_LENGTH = 100;
const SUFFIX_MARK = '~';

/** JSON with the keys in order, so that equal values give equal strings. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

/** A short hash of a text (cyrb53), as 11 hex digits. Not for security: only to name a copy. */
function shortHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(11, '0');
}

/** The id of the second form: the old id, shortened if needed, and a mark of the value. */
function copyId(id: string, value: unknown): string {
  const suffix = `${SUFFIX_MARK}${shortHash(`${id}\n${canonical(value)}`)}`;
  return `${id.slice(0, MAX_ID_LENGTH - suffix.length)}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const OFFSET_FIELDS: readonly (readonly [string, string])[] = [
  ['x', 'y'],
  ['x2', 'y2'],
];

function offsetElement(element: Record<string, unknown>): Record<string, unknown> {
  const moved = { ...element };
  for (const [xKey, yKey] of OFFSET_FIELDS) {
    const x = moved[xKey];
    const y = moved[yKey];
    if (typeof x === 'number') moved[xKey] = x + CANVAS_COPY_OFFSET;
    if (typeof y === 'number') moved[yKey] = y + CANVAS_COPY_OFFSET;
  }
  return moved;
}

/** The second form of a canvas element: a new id and an offset. */
function doubleElement(key: string, value: unknown): [string, unknown] {
  const id = copyId(key, value);
  if (!isRecord(value)) return [id, value];
  return [id, { ...offsetElement(value), id }];
}

/**
 * The second form of an annotation, which sits under "target|id". A value that cannot be read
 * is kept as it is under a new key, so that it is not lost.
 */
function doubleAnnotation(key: string, value: unknown): [string, unknown] {
  const at = key.lastIndexOf(ID_SEPARATOR);
  const target = at < 0 ? '' : key.slice(0, at + 1);
  const id = copyId(at < 0 ? key : key.slice(at + 1), value);
  const newKey = `${target}${id}`;
  if (typeof value !== 'string') return [newKey, value];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return [newKey, value];
    return [newKey, JSON.stringify({ ...parsed, id })];
  } catch {
    return [newKey, value];
  }
}

/**
 * What to add to `live` so that it holds every entry of `held`. Pure: it changes neither map.
 */
export function uniteMaps(
  live: ReadonlyMap<string, unknown>,
  held: ReadonlyMap<string, unknown>,
  kind: UniteKind
): UniteResult {
  const add: [string, unknown][] = [];
  let doubled = 0;
  for (const [key, value] of held) {
    if (!live.has(key)) {
      add.push([key, value]);
      continue;
    }
    if (canonical(live.get(key)) === canonical(value)) continue;
    const [newKey, newValue] =
      kind === 'canvas' ? doubleElement(key, value) : doubleAnnotation(key, value);
    // The second form is already there (a run before this one made it): leave it, even moved
    if (live.has(newKey)) continue;
    add.push([newKey, newValue]);
    doubled += 1;
  }
  return { add, doubled };
}

const entriesOf = (doc: Y.Doc, name: string): Map<string, unknown> => {
  const map = new Map<string, unknown>();
  doc.getMap<unknown>(name).forEach((value, key) => map.set(key, value));
  return map;
};

/**
 * Unite the canvas elements and the annotations of a held copy into the live document, in one
 * transaction. Running it again adds nothing.
 */
export function uniteDocs(live: Y.Doc, held: Y.Doc): { added: number; doubled: number } {
  const canvas = uniteMaps(entriesOf(live, CANVAS_MAP), entriesOf(held, CANVAS_MAP), 'canvas');
  const notes = ANNOTATION_MAPS.map((name) => ({
    name,
    ...uniteMaps(entriesOf(live, name), entriesOf(held, name), 'annotation'),
  }));
  const added = canvas.add.length + notes.reduce((sum, part) => sum + part.add.length, 0);
  if (added > 0) {
    live.transact(() => {
      const elements = live.getMap<unknown>(CANVAS_MAP);
      for (const [key, value] of canvas.add) elements.set(key, value);
      for (const part of notes) {
        const map = live.getMap<unknown>(part.name);
        for (const [key, value] of part.add) map.set(key, value);
      }
    });
  }
  return {
    added,
    doubled: canvas.doubled + notes.reduce((sum, part) => sum + part.doubled, 0),
  };
}
