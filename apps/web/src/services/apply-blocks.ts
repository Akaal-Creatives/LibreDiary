/**
 * Put the blocks that a member chose into the live document of a page, as ordinary edits.
 * The member compared the page as it was then (`comparedKeys`) with another copy, and the
 * result of the choices is `chosenKeys`. Other members may have typed since. So each place
 * where the two lists differ is found again in the page as it is now, by the blocks that it
 * held then. A place that is not found any more is left alone and counted: it changed meanwhile,
 * and the text of the other member stays.
 *
 * Nothing here loads a Yjs update into the live document. It builds one ProseMirror
 * transaction, so that one undo step reverts it.
 */
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { UnmergeableError, blockEntriesOfDocument, twoWayChunks } from './content-merge';

export interface BlockOp {
  from: number;
  to: number;
  nodes: ProseMirrorNode[];
}

export interface BlockPlan {
  ops: BlockOp[];
  /** Places that changed while the member chose: nothing was written there. */
  skipped: number;
}

/** The index of the first run of `run` in `list` that starts at or after `from`, or -1. */
function findRun(list: readonly string[], run: readonly string[], from: number): number {
  for (let start = from; start + run.length <= list.length; start++) {
    if (run.every((key, offset) => list[start + offset] === key)) return start;
  }
  return -1;
}

/** The blocks of a document, the offsets of its top-level nodes, and where the last one ends. */
function layoutOf(doc: ProseMirrorNode) {
  const keys = blockEntriesOfDocument(doc).map((entry) => entry.key);
  const starts: number[] = [];
  let end = 0;
  doc.forEach((child) => {
    starts.push(end);
    end += child.nodeSize;
  });
  return { keys, end, startOf: (index: number) => (index < starts.length ? starts[index]! : end) };
}

/** The nodes of the chosen blocks, as a copy holds them. */
function nodesOf(
  keys: readonly string[],
  originals: ReadonlyMap<string, string>,
  schema: Schema
): ProseMirrorNode[] {
  return keys.map((key) => {
    const json = originals.get(key);
    if (json === undefined) throw new UnmergeableError('No copy holds a chosen block');
    try {
      return schema.nodeFromJSON(JSON.parse(json) as unknown);
    } catch {
      throw new UnmergeableError('A chosen block is not a block of this editor');
    }
  });
}

type Layout = ReturnType<typeof layoutOf>;

/** Where the plan is in the page as it is now. */
interface Place {
  /** The index of the next block to look at: the place after the last one found. */
  cursor: number;
  /** False when the place before is lost: a block that is added then goes to the end. */
  anchored: boolean;
  skipped: number;
}

/** A run that both lists share: the place moves behind it. */
function passSame(layout: Layout, run: readonly string[], place: Place): void {
  const found = findRun(layout.keys, run, place.cursor);
  place.anchored = found >= 0;
  if (found >= 0) place.cursor = found + run.length;
}

/** Blocks that only the chosen list has: put them after the last place found. */
function insertOp(layout: Layout, nodes: ProseMirrorNode[], place: Place): BlockOp | null {
  // A page with no block holds only empty paragraphs: the blocks take their place
  if (layout.keys.length === 0) return { from: 0, to: layout.end, nodes };
  if (nodes.length === 0) return null;
  const index = place.anchored ? Math.min(place.cursor, layout.keys.length) : layout.keys.length;
  const at = layout.startOf(index);
  return { from: at, to: at, nodes };
}

/** Blocks of the page then that the choice replaces or removes: found again by what they held. */
function replaceOp(
  layout: Layout,
  old: readonly string[],
  nodes: ProseMirrorNode[],
  place: Place
): BlockOp | null {
  const found = findRun(layout.keys, old, place.cursor);
  place.anchored = found >= 0;
  if (found < 0) {
    place.skipped += 1;
    return null;
  }
  place.cursor = found + old.length;
  return { from: layout.startOf(found), to: layout.startOf(found + old.length), nodes };
}

/**
 * @param originals The node of each block key, as a copy holds it
 * @throws UnmergeableError when a chosen block is held by no copy, or is no block of this editor
 */
export function planBlockEdits(
  doc: ProseMirrorNode,
  comparedKeys: readonly string[],
  chosenKeys: readonly string[],
  originals: ReadonlyMap<string, string>,
  schema: Schema
): BlockPlan {
  const layout = layoutOf(doc);
  const place: Place = { cursor: 0, anchored: true, skipped: 0 };
  const ops: BlockOp[] = [];
  for (const chunk of twoWayChunks(comparedKeys, chosenKeys)) {
    if (chunk.kind === 'same') {
      passSame(layout, chunk.items, place);
      continue;
    }
    const nodes = nodesOf(chunk.b, originals, schema);
    const op =
      chunk.a.length === 0
        ? insertOp(layout, nodes, place)
        : replaceOp(layout, chunk.a, nodes, place);
    if (op) ops.push(op);
  }
  return { ops, skipped: place.skipped };
}

/** Add the plan to a transaction. The last place goes first, so that no position moves. */
export function applyBlockEdits(tr: Transaction, plan: BlockPlan): Transaction {
  for (const op of [...plan.ops].sort((a, b) => b.from - a.from)) {
    if (op.nodes.length === 0) tr.delete(op.from, op.to);
    else tr.replaceWith(op.from, op.to, op.nodes);
  }
  return tr;
}

/**
 * Put the chosen blocks into the page of an editor, as one transaction, and say how many places
 * did not take them: places that changed meanwhile, and a block that is not in the page
 * afterwards. Zero means that all of it is in.
 */
export function putIntoPage(
  editor: Editor,
  compared: readonly string[],
  chosen: readonly string[],
  originals: ReadonlyMap<string, string>
): number {
  const plan = planBlockEdits(editor.state.doc, compared, chosen, originals, editor.schema);
  if (plan.ops.length > 0) editor.view.dispatch(applyBlockEdits(editor.state.tr, plan));
  if (plan.skipped > 0) return plan.skipped;
  const inPage = new Set(blockEntriesOfDocument(editor.state.doc).map((entry) => entry.key));
  const missing = chosen.filter((key) => !compared.includes(key) && !inPage.has(key));
  return missing.length > 0 ? 1 : 0;
}
