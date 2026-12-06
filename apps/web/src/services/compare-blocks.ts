/**
 * The compare screen, without the screen: two lists of blocks are cut into the runs
 * that they share and the differences, each difference gets a choice, and the choices
 * give the blocks of the page. No Vue, no network. The cutting is `twoWayChunks` of the
 * merge core; nothing here picks a side (decision D-20, 06/12/2026).
 */
import { twoWayChunks } from './content-merge';

export type Choice = 'first' | 'second' | 'both';
export type Shortcut = Choice;

export interface CompareDifference {
  kind: 'difference';
  /** The place of the difference among the differences, from 0. */
  id: number;
  first: string[];
  second: string[];
}
export type CompareItem = { kind: 'same'; blocks: string[] } | CompareDifference;

/** The most words and spaces of one text that are compared word by word; a longer one is shown whole. */
const MAX_TOKENS_TO_COMPARE = 1200;

export function compareItems(first: readonly string[], second: readonly string[]): CompareItem[] {
  let id = 0;
  return twoWayChunks(first, second).map((chunk) =>
    chunk.kind === 'same'
      ? { kind: 'same', blocks: chunk.items }
      : { kind: 'difference', id: id++, first: chunk.a, second: chunk.b }
  );
}

export const differencesOf = (items: readonly CompareItem[]): CompareDifference[] =>
  items.filter((item): item is CompareDifference => item.kind === 'difference');

/**
 * The blocks of the page that the choices make. `choices` is indexed by the id of the
 * difference.
 * @throws Error when a difference has no choice: no result is made from an open question
 */
export function resolveChoices(
  items: readonly CompareItem[],
  choices: readonly (Choice | null | undefined)[]
): string[] {
  return items.flatMap((item) => {
    if (item.kind === 'same') return item.blocks;
    const choice = choices[item.id];
    switch (choice) {
      case 'first':
        return item.first;
      case 'second':
        return item.second;
      case 'both':
        return [...item.first, ...item.second];
      case null:
      case undefined:
        throw new Error(`Difference ${item.id} has no choice`);
      default: {
        const unknown: never = choice;
        throw new Error(`Unknown choice ${String(unknown)}`);
      }
    }
  });
}

/** The same choice for every difference. */
export const shortcutChoices = (items: readonly CompareItem[], mode: Shortcut): Choice[] =>
  differencesOf(items).map(() => mode);

/** How many blocks a shortcut leaves out of the page: those that only the other side has. */
export function leftOutBy(items: readonly CompareItem[], mode: Shortcut): number {
  return differencesOf(items).reduce((total, difference) => {
    if (mode === 'first') return total + difference.second.length;
    if (mode === 'second') return total + difference.first.length;
    return total;
  }, 0);
}

/** A stable name for a difference, to keep a choice when the copies are read again. */
export const differenceSignature = (difference: CompareDifference): string =>
  JSON.stringify([difference.first, difference.second]);

interface JsonNode {
  type?: string;
  text?: string;
  content?: JsonNode[];
}

/** The text of a block, with a space between the blocks inside it. Empty for a block that cannot be read. */
export function blockText(block: string): string {
  let node: JsonNode;
  try {
    node = JSON.parse(block) as JsonNode;
  } catch {
    return '';
  }
  const read = (current: JsonNode): string => {
    if (typeof current.text === 'string') return current.text;
    const parts = (current.content ?? []).map(read);
    return current.content?.some((child) => child.type === 'text')
      ? parts.join('')
      : parts.join(' ');
  };
  return read(node).trim();
}

export function wordCount(blocks: readonly string[]): number {
  return blocks.reduce((total, block) => {
    const words = blockText(block).split(/\s+/).filter(Boolean);
    return total + words.length;
  }, 0);
}

export interface TextPart {
  text: string;
  /** The words are in this copy only. */
  only: boolean;
}

/**
 * Two texts cut into words, with the words that only one of them has marked. Null for a
 * text that is too long to compare, so that a page never freezes.
 */
export function inlineDiff(
  first: string,
  second: string
): { first: TextPart[]; second: TextPart[] } | null {
  const a = first.split(/(\s+)/).filter(Boolean);
  const b = second.split(/(\s+)/).filter(Boolean);
  if (a.length > MAX_TOKENS_TO_COMPARE || b.length > MAX_TOKENS_TO_COMPARE) return null;
  const firstParts: TextPart[] = [];
  const secondParts: TextPart[] = [];
  for (const chunk of twoWayChunks(a, b)) {
    if (chunk.kind === 'same') {
      for (const text of chunk.items) {
        firstParts.push({ text, only: false });
        secondParts.push({ text, only: false });
      }
    } else {
      for (const text of chunk.a) firstParts.push({ text, only: !/^\s+$/.test(text) });
      for (const text of chunk.b) secondParts.push({ text, only: !/^\s+$/.test(text) });
    }
  }
  return { first: firstParts, second: secondParts };
}
