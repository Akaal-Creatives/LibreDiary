/**
 * The merge core: compare the copies of a page on detached documents, and say what
 * is provable. No Vue, no network. Used by the adoption of a page, and later by the
 * compare screen and the offline merge.
 *
 * A block is a top-level node of the editor document. Two blocks are equal when their
 * normalised JSON is equal; the key of a block is that JSON itself, so that two
 * different blocks never share a key.
 *
 * Nothing here picks a winner. Two server copies with no common base that differ are
 * DIFFERENT, whatever the age of the page (decision D-20, 06/12/2026). The true
 * three-way merge needs a base, and returns either a merged list or the differences.
 */
import * as Y from 'yjs';
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { isSealedContent } from '@librediary/shared/utils';
import { parseSavedHtml } from '@/utils/savedHtml';
import { YJS_FIELD, seedClientId } from '@/utils/seedYDoc';

/** The server copies of a page, compared. */
export type ServerCopyClass = 'BOTH_EMPTY' | 'ONLY_HTML' | 'ONLY_YJS' | 'EQUAL' | 'DIFFERENT';

/** Roots of a Yjs document besides the body that a page may hold. */
const KNOWN_ROOTS: ReadonlySet<string> = new Set([
  YJS_FIELD,
  'annotations',
  'canvas-elements',
  'pdfHighlights',
  'pdfMarginNotes',
]);

/** A copy that no result may be made from. */
export class UnmergeableError extends Error {}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface JsonNode {
  type: string;
  attrs?: Record<string, Json>;
  content?: JsonNode[];
  marks?: { type: string; attrs?: Record<string, Json> }[];
  text?: string;
}

/** Attributes that the editor or a converter makes up: they say nothing about the text. */
const GENERATED_ATTRS = new Set(['id', 'blockId', 'uid', 'nodeId']);
/** An embed derives embedUrl from url, and a re-parse may derive it again differently. */
const DERIVED_ATTRS: Record<string, string[]> = { embed: ['embedUrl'] };

function cleanAttrs(type: string, attrs: Record<string, Json> | undefined) {
  if (!attrs) return undefined;
  const derived = DERIVED_ATTRS[type] ?? [];
  const kept = Object.entries(attrs).filter(
    ([name]) => !GENERATED_ATTRS.has(name) && !derived.includes(name)
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** Collapse runs of white space, and trim the ends of the text block. Never in code. */
function normaliseInline(children: JsonNode[]): JsonNode[] {
  // Inline code keeps its spaces: they are visible
  const isPlain = (child: JsonNode) =>
    child.type === 'text' && !child.marks?.some((mark) => mark.type === 'code');
  const squashed = children.map((child) =>
    isPlain(child) ? { ...child, text: (child.text ?? '').replace(/\s+/g, ' ') } : child
  );
  const first = squashed[0];
  if (first && isPlain(first)) squashed[0] = { ...first, text: (first.text ?? '').trimStart() };
  const lastIndex = squashed.length - 1;
  const last = squashed[lastIndex];
  if (last && isPlain(last)) {
    squashed[lastIndex] = { ...last, text: (last.text ?? '').trimEnd() };
  }
  return squashed.filter((child) => child.type !== 'text' || child.text !== '');
}

function normaliseNode(node: JsonNode, insideCode = false): JsonNode {
  const isCode = insideCode || node.type === 'codeBlock';
  let content = node.content?.map((child) => normaliseNode(child, isCode));
  if (content && isCode && node.type === 'codeBlock') {
    // The parser drops the newline at the end of a code block that the editor keeps
    const lastIndex = content.length - 1;
    const last = content[lastIndex];
    if (last?.type === 'text' && last.text?.endsWith('\n')) {
      content[lastIndex] = { ...last, text: last.text.replace(/\n$/, '') };
      content = content.filter((child) => child.type !== 'text' || child.text !== '');
    }
  } else if (content && !isCode && content.some((child) => child.type === 'text')) {
    content = normaliseInline(content);
  }
  const attrs = cleanAttrs(node.type, node.attrs);
  return {
    type: node.type,
    ...(attrs && { attrs }),
    ...(content && content.length > 0 && { content }),
    ...(node.marks && node.marks.length > 0 && { marks: node.marks }),
    ...(node.text !== undefined && { text: node.text }),
  };
}

/** JSON with the keys in order, so that equal blocks give equal strings. */
function canonical(value: Json | undefined): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

const isEmptyParagraph = (node: JsonNode) =>
  node.type === 'paragraph' && !node.content && !cleanAttrs('paragraph', node.attrs);

/** The block keys of an editor document, in order. A trailing empty paragraph is not a block. */
function blocksOfDocument(doc: ProseMirrorNode): string[] {
  const nodes: JsonNode[] = [];
  doc.forEach((child) => nodes.push(normaliseNode(child.toJSON() as JsonNode)));
  while (nodes.length > 0 && isEmptyParagraph(nodes[nodes.length - 1]!)) nodes.pop();
  return nodes.map((node) => canonical(node as unknown as Json));
}

/**
 * The blocks of saved text, parsed as the page view parses it.
 * @throws UnmergeableError for a ciphertext: the workspace is locked
 */
export function blocksOfHtml(html: string, schema: Schema): string[] {
  if (isSealedContent(html)) throw new UnmergeableError('The saved text is ciphertext');
  return blocksOfDocument(parseSavedHtml(html, schema));
}

/** What one root type of a Yjs document holds: its keys, and the length of its list. */
function contentOf(type: Y.Doc['share'] extends Map<string, infer T> ? T : never): {
  keys: Set<string>;
  length: number;
} {
  const keys = new Set<string>();
  for (const [key, item] of type._map) if (!item.deleted) keys.add(key);
  let length = 0;
  for (let item = type._start; item; item = item.right) if (!item.deleted) length += item.length;
  return { keys, length };
}

/** What a document holds under each root besides the body: annotations, marks, elements. */
export function footprint(doc: Y.Doc): Map<string, { keys: Set<string>; length: number }> {
  const found = new Map<string, { keys: Set<string>; length: number }>();
  for (const [name, type] of doc.share) {
    const content = contentOf(type);
    if (name !== YJS_FIELD && (content.keys.size > 0 || content.length > 0))
      found.set(name, content);
  }
  return found;
}

/**
 * Whether a document is one that a result may be made from: every part is there, and
 * it holds no root that this app does not know.
 * @throws UnmergeableError
 */
function assertMergeable(ydoc: Y.Doc): void {
  if (ydoc.store.pendingStructs || ydoc.store.pendingDs) {
    throw new UnmergeableError('A part of the state is missing');
  }
  const unknown = [...footprint(ydoc).keys()].find((name) => !KNOWN_ROOTS.has(name));
  if (unknown) throw new UnmergeableError(`The state holds a "${unknown}" root`);
}

/** The blocks of the body of a Yjs document (field "default"). */
export function blocksOfYjs(ydoc: Y.Doc, schema: Schema): string[] {
  assertMergeable(ydoc);
  return blocksOfDocument(
    yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment(YJS_FIELD), schema)
  );
}

/** A Yjs document made from a state, or an error when the state is not whole. */
export function docFromState(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  try {
    assertMergeable(doc);
  } catch (error) {
    doc.destroy();
    throw error;
  }
  return doc;
}

// ---------------------------------------------------------------------------
// The two server copies
// ---------------------------------------------------------------------------

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * The class of two copies that have no common base. DIFFERENT is never merged: a block
 * on one side only cannot be told apart as "added here" or "deleted there". The age of
 * the page and the flag htmlFromYjs prove nothing about which copy is later (a restore
 * of release 1.24.16 or 1.24.17 left the flag with a changed state), so they are no input.
 */
export function classifyServerCopies(
  htmlBlocks: readonly string[],
  yjsBlocks: readonly string[]
): ServerCopyClass {
  if (htmlBlocks.length === 0 && yjsBlocks.length === 0) return 'BOTH_EMPTY';
  if (yjsBlocks.length === 0) return 'ONLY_HTML';
  if (htmlBlocks.length === 0) return 'ONLY_YJS';
  return same(htmlBlocks, yjsBlocks) ? 'EQUAL' : 'DIFFERENT';
}

/**
 * The Yjs state for a page that has saved text only: the body from the text, and every
 * root of the old state beside the body carried over (annotations, canvas elements, PDF
 * marks). The body is made with a client id from the text, so that two browsers that
 * build at the same time make the same items.
 * @throws UnmergeableError when the old state has a body, an unknown root or a missing part
 */
export function buildStateFromHtml(
  html: string,
  schema: Schema,
  oldState: Uint8Array | null
): Uint8Array {
  const result = new Y.Doc();
  try {
    if (oldState) {
      Y.applyUpdate(result, oldState);
      assertMergeable(result);
      const body = result.getXmlFragment(YJS_FIELD);
      // The editor keeps one empty paragraph in a page with no text: that is no body
      if (blocksOfYjs(result, schema).length > 0) {
        throw new UnmergeableError('The old state has a body');
      }
      if (body.length > 0) body.delete(0, body.length);
    }
    const seed = new Y.Doc();
    try {
      seed.clientID = seedClientId(html);
      prosemirrorToYXmlFragment(parseSavedHtml(html, schema), seed.getXmlFragment(YJS_FIELD));
      Y.applyUpdate(result, Y.encodeStateAsUpdate(seed));
    } finally {
      seed.destroy();
    }
    return Y.encodeStateAsUpdate(result);
  } finally {
    result.destroy();
  }
}

// ---------------------------------------------------------------------------
// Differences and the three-way merge
// ---------------------------------------------------------------------------

/** Index pairs of a longest common subsequence. */
function lcs<T>(a: readonly T[], b: readonly T[], key: (item: T) => string): [number, number][] {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i]![j] =
        key(a[i]!) === key(b[j]!)
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (key(a[i]!) === key(b[j]!)) pairs.push([i++, j++]);
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

const sameBy = <T>(a: readonly T[], b: readonly T[], key: (item: T) => string) =>
  a.length === b.length && a.every((item, index) => key(item) === key(b[index]!));

/** One question that the merge cannot answer: the blocks of each side, and of the base. */
export interface Difference<T> {
  base: T[];
  mine: T[];
  other: T[];
}

/** A part of the lists: blocks that both sides agree on, or one open question. */
export type Chunk<T> = { kind: 'clean'; blocks: T[] } | ({ kind: 'difference' } & Difference<T>);

export type ThreeWayResult<T> =
  | { kind: 'merged'; blocks: T[] }
  // `chunks` is the whole list in order, for a screen that shows each question in place
  | { kind: 'differences'; differences: Difference<T>[]; chunks: Chunk<T>[] };

/**
 * The true three-way merge of block lists, with a base. The result is a merged list only
 * when no difference is open; otherwise it is the list of differences, and no function
 * returns a merged body with a difference left in it.
 */
export function diff3Blocks<T = string>(
  base: readonly T[],
  mine: readonly T[],
  other: readonly T[],
  key: (item: T) => string = String
): ThreeWayResult<T> {
  const m = new Map(lcs(base, mine, key));
  const o = new Map(lcs(base, other, key));
  const chunks: Chunk<T>[] = [];
  let b = 0;
  let i = 0;
  let j = 0;
  const region = (baseEnd: number, mineEnd: number, otherEnd: number) => {
    const B = base.slice(b, baseEnd);
    const M = mine.slice(i, mineEnd);
    const O = other.slice(j, otherEnd);
    if (B.length === 0 && M.length === 0 && O.length === 0) return;
    if (sameBy(M, O, key)) chunks.push({ kind: 'clean', blocks: [...M] });
    else if (sameBy(M, B, key)) chunks.push({ kind: 'clean', blocks: [...O] });
    else if (sameBy(O, B, key)) chunks.push({ kind: 'clean', blocks: [...M] });
    else chunks.push({ kind: 'difference', base: [...B], mine: [...M], other: [...O] });
  };
  for (let k = 0; k < base.length; k++) {
    const mi = m.get(k);
    const oj = o.get(k);
    if (mi === undefined || oj === undefined) continue;
    region(k, mi, oj);
    chunks.push({ kind: 'clean', blocks: [base[k]!] });
    b = k + 1;
    i = mi + 1;
    j = oj + 1;
  }
  region(base.length, mine.length, other.length);

  const differences = chunks.flatMap((chunk) =>
    chunk.kind === 'difference' ? [{ base: chunk.base, mine: chunk.mine, other: chunk.other }] : []
  );
  if (differences.length > 0) return { kind: 'differences', differences, chunks };
  return {
    kind: 'merged',
    blocks: chunks.flatMap((chunk) => (chunk.kind === 'clean' ? chunk.blocks : [])),
  };
}

/** The places where two lists differ, for the compare screen. Equal lists give none. */
export function twoWayDifferences<T = string>(
  a: readonly T[],
  b: readonly T[],
  key: (item: T) => string = String
): { a: T[]; b: T[] }[] {
  const pairs = lcs(a, b, key);
  const found: { a: T[]; b: T[] }[] = [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [a.length, b.length] as [number, number]]) {
    if (pi > i || pj > j) found.push({ a: a.slice(i, pi), b: b.slice(j, pj) });
    i = pi + 1;
    j = pj + 1;
  }
  return found;
}
