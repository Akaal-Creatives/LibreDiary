/**
 * The check of a device that edited a live page while it was disconnected. It runs on
 * detached documents, before the provider meets the working document, because a Yjs merge
 * cannot be undone. Three documents go in: the device copy, the server state, and the base
 * (the state at the last moment the device was fully in sync). One answer comes out:
 *
 * - `receive`: the server holds everything the device holds. Nothing is sent.
 * - `send`: the device holds everything the server holds. Nothing can clash.
 * - `merged`: both changed, in different blocks. Yjs may merge them.
 * - `differences`: a block changed on both sides. The member must choose. Nothing is sent.
 * - `unreadable`: a copy cannot be read as blocks. Nothing is sent.
 *
 * With no usable base nothing is guessed: blocks that differ are a difference.
 * No Vue and no network here.
 */
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import {
  UnmergeableError,
  blockEntriesOfYjs,
  diff3Blocks,
  twoWayChunks,
  type BlockEntry,
  type Chunk,
} from './content-merge';
import { ANNOTATION_MAPS, CANVAS_MAP, canonical, uniteMaps, type UniteKind } from './unite-maps';

/** An entry of a shared map that both sides changed to a different value. */
export interface DoubledEntry {
  map: string;
  key: string;
  device: unknown;
  server: unknown;
}

export type OfflineCheck =
  | { kind: 'receive' }
  | { kind: 'send' }
  | { kind: 'merged'; blocks: BlockEntry[]; doubled: DoubledEntry[] }
  | {
      kind: 'differences';
      /** Whether a base was used. Without one, every block that differs is a difference. */
      basis: 'base' | 'none';
      chunks: Chunk<BlockEntry>[];
      /** The page with the changes by others at each difference, and every clean change. */
      others: BlockEntry[];
      /** The page with the offline changes of this device at each difference. */
      mine: BlockEntry[];
      doubled: DoubledEntry[];
    }
  | { kind: 'unreadable' };

/**
 * Whether `outer` holds every change that `inner` holds: each clock of its state vector,
 * and each deletion. Proven on the structures, not on the text.
 */
export function containsState(outer: Y.Doc, inner: Y.Doc): boolean {
  return containsClocks(outer, inner) && containsDeletions(outer, inner);
}

function containsClocks(outer: Y.Doc, inner: Y.Doc): boolean {
  const have = Y.decodeStateVector(Y.encodeStateVector(outer));
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(inner))) {
    if ((have.get(client) ?? 0) < clock) return false;
  }
  return true;
}

function containsDeletions(outer: Y.Doc, inner: Y.Doc): boolean {
  const outerDeleted = Y.createDeleteSetFromStructStore(outer.store);
  const innerDeleted = Y.createDeleteSetFromStructStore(inner.store);
  for (const [client, items] of innerDeleted.clients) {
    if (!coversRanges(outerDeleted.clients.get(client) ?? [], items)) return false;
  }
  return true;
}

interface ClockRange {
  clock: number;
  len: number;
}

/** Whether the sorted ranges `covers` hold each of the sorted ranges `items` whole. */
function coversRanges(covers: readonly ClockRange[], items: readonly ClockRange[]): boolean {
  let at = 0;
  for (const item of items) {
    while (at < covers.length && covers[at]!.clock + covers[at]!.len <= item.clock) at++;
    const cover = covers[at];
    if (!cover || cover.clock > item.clock || cover.clock + cover.len < item.clock + item.len) {
      return false;
    }
  }
  return true;
}

const keyOf = (entry: BlockEntry) => entry.key;

/**
 * Cut a difference of three equal-length lists into one place for each block, so that two
 * blocks next to each other that changed on different sides are no difference. Only when no
 * block was added or deleted on either side: then the blocks line up by position.
 */
function splitInPlace(chunk: Extract<Chunk<BlockEntry>, { kind: 'difference' }>) {
  const { base, mine, other } = chunk;
  const lined = base.length > 1 && mine.length === base.length && other.length === base.length;
  if (!lined) return [chunk];
  return base.map((was, index): Chunk<BlockEntry> => {
    const here = mine[index]!;
    const there = other[index]!;
    if (here.key === there.key || there.key === was.key) return { kind: 'clean', blocks: [here] };
    if (here.key === was.key) return { kind: 'clean', blocks: [there] };
    return { kind: 'difference', base: [was], mine: [here], other: [there] };
  });
}

/** The chunks of the three-way merge: a merged list is one clean chunk. */
function threeWayChunks(
  base: BlockEntry[],
  mine: BlockEntry[],
  other: BlockEntry[]
): Chunk<BlockEntry>[] {
  const result = diff3Blocks(base, mine, other, keyOf);
  return result.kind === 'merged' ? [{ kind: 'clean', blocks: result.blocks }] : result.chunks;
}

function refine(chunks: Chunk<BlockEntry>[]): Chunk<BlockEntry>[] {
  return chunks.flatMap((chunk) => (chunk.kind === 'difference' ? splitInPlace(chunk) : [chunk]));
}

const MAP_NAMES: readonly string[] = [CANVAS_MAP, ...ANNOTATION_MAPS];

const kindOf = (map: string): UniteKind => (map === CANVAS_MAP ? 'canvas' : 'annotation');

/** The value of an entry as canonical JSON, or undefined when the map lacks it. */
const canonicalAt = (map: Y.Map<unknown> | undefined, key: string): string | undefined =>
  map?.has(key) ? canonical(map.get(key)) : undefined;

/**
 * Add each value under `key` to the map as a second form, beside the form that the map holds:
 * a value that the map holds already adds nothing.
 * @returns how many second forms were added
 */
function addSecondForms(
  target: Y.Map<unknown>,
  kind: UniteKind,
  key: string,
  values: readonly unknown[]
): number {
  const current = new Map<string, unknown>();
  target.forEach((value, mapKey) => current.set(mapKey, value));
  let added = 0;
  for (const value of values) {
    for (const [newKey, item] of uniteMaps(current, new Map([[key, value]]), kind).add) {
      target.set(newKey, item);
      current.set(newKey, item);
      added += 1;
    }
  }
  return added;
}

/**
 * The entries of the canvas and the annotations that both sides changed to different values.
 * A Yjs map keeps one of them and loses the other, so both are kept after the merge (D-25).
 */
function doubledEntries(device: Y.Doc, server: Y.Doc, base: Y.Doc | null): DoubledEntry[] {
  const found: DoubledEntry[] = [];
  for (const map of MAP_NAMES) {
    const was = base?.getMap<unknown>(map);
    const here = device.getMap<unknown>(map);
    const there = server.getMap<unknown>(map);
    here.forEach((value, key) => {
      if (!there.has(key)) return;
      const other = there.get(key);
      const origin = canonicalAt(was, key);
      const changedHere = canonical(value) !== origin;
      const changedThere = canonical(other) !== origin;
      if (changedHere && changedThere && canonical(value) !== canonical(other)) {
        found.push({ map, key, device: value, server: other });
      }
    });
  }
  return found;
}

/**
 * Keep both values of each entry that both sides changed, after the merge: the form that
 * the live map holds stays, and the other one is added under a new key. Running it again
 * adds nothing.
 * @returns how many second forms were added
 */
export function applyDoubled(live: Y.Doc, doubled: readonly DoubledEntry[]): number {
  let added = 0;
  live.transact(() => {
    for (const entry of doubled) {
      const map = live.getMap<unknown>(entry.map);
      added += addSecondForms(map, kindOf(entry.map), entry.key, [entry.device, entry.server]);
    }
  });
  return added;
}

interface MapCounts {
  changed: number;
  doubled: number;
}

/** Put the change of the device to one entry into the live map, as `mergeMaps` says. */
function mergeEntry(
  target: Y.Map<unknown>,
  here: Y.Map<unknown>,
  was: Y.Map<unknown> | undefined,
  kind: UniteKind,
  key: string
): MapCounts {
  const mine = canonicalAt(here, key);
  const origin = canonicalAt(was, key);
  const now = canonicalAt(target, key);
  if (mine === origin || mine === now) return { changed: 0, doubled: 0 };
  // Only a base proves that the live entry is the old one
  const liveIsOld = origin !== undefined && now === origin;
  if (mine === undefined) {
    // The device deleted it
    if (!liveIsOld) return { changed: 0, doubled: 0 };
    target.delete(key);
    return { changed: 1, doubled: 0 };
  }
  if (now === undefined || liveIsOld) {
    target.set(key, here.get(key));
    return { changed: 1, doubled: 0 };
  }
  return { changed: 0, doubled: addSecondForms(target, kind, key, [here.get(key)]) };
}

/**
 * Put the changes that the device made to the canvas and the annotations into the live
 * document, in one transaction. A change of the device goes in when the live document did
 * not change that entry. An entry that both changed, or that has no base to prove who changed
 * it, is kept twice (D-25). A deletion goes in only when the base proves the live entry is
 * the one that the device deleted. Running it again adds nothing.
 * @returns how many entries were added or changed, and how many are second forms
 */
export function mergeMaps(live: Y.Doc, device: Y.Doc, base: Y.Doc | null): MapCounts {
  const counts: MapCounts = { changed: 0, doubled: 0 };
  live.transact(() => {
    for (const name of MAP_NAMES) {
      const target = live.getMap<unknown>(name);
      const here = device.getMap<unknown>(name);
      const was = base?.getMap<unknown>(name);
      const keys = new Set<string>([...here.keys(), ...(was ? was.keys() : [])]);
      for (const key of keys) {
        const entry = mergeEntry(target, here, was, kindOf(name), key);
        counts.changed += entry.changed;
        counts.doubled += entry.doubled;
      }
    }
  });
  return counts;
}

/** The base, or null when it cannot be one: it must be part of both copies. */
function usableBase(base: Y.Doc | null, device: Y.Doc, server: Y.Doc): Y.Doc | null {
  if (!base) return null;
  return containsState(device, base) && containsState(server, base) ? base : null;
}

/** The blocks that Yjs makes from the two copies, on a detached document. */
function yjsMergeOf(device: Y.Doc, server: Y.Doc, schema: Schema): BlockEntry[] {
  const merged = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(server));
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(device));
    return blockEntriesOfYjs(merged, schema);
  } finally {
    merged.destroy();
  }
}

const sameKeys = (a: readonly BlockEntry[], b: readonly BlockEntry[]) =>
  a.length === b.length && a.every((entry, index) => entry.key === b[index]!.key);

/**
 * What to do with the offline edits of a device. The documents are only read.
 * @throws never for an unreadable copy: that is the answer `unreadable`
 */
export function checkOfflineEdits(input: {
  device: Y.Doc;
  server: Y.Doc;
  base: Y.Doc | null;
  schema: Schema;
}): OfflineCheck {
  const { device, server, schema } = input;
  if (containsState(server, device)) return { kind: 'receive' };
  if (containsState(device, server)) return { kind: 'send' };
  const base = usableBase(input.base, device, server);
  try {
    const mine = blockEntriesOfYjs(device, schema);
    const others = blockEntriesOfYjs(server, schema);
    const ancestor = base ? blockEntriesOfYjs(base, schema) : null;
    const doubled = doubledEntries(device, server, base);
    const twoWay = () =>
      refine(
        twoWayChunks(mine, others, keyOf).map((chunk): Chunk<BlockEntry> =>
          chunk.kind === 'same'
            ? { kind: 'clean', blocks: chunk.items }
            : { kind: 'difference', base: [], mine: chunk.a, other: chunk.b }
        )
      );
    let chunks = ancestor ? refine(threeWayChunks(ancestor, mine, others)) : twoWay();
    let basis: 'base' | 'none' = ancestor ? 'base' : 'none';
    if (!chunks.some((chunk) => chunk.kind === 'difference')) {
      const blocks = chunks.flatMap((chunk) => (chunk.kind === 'clean' ? chunk.blocks : []));
      // Yjs merges by character identity, not by block text: a block that the other side
      // changed and then changed back looks unchanged here but mixes in Yjs. Merge detached
      // copies first; a result that is not the block merge is a question, never a silent mix.
      if (sameKeys(yjsMergeOf(device, server, schema), blocks)) {
        return { kind: 'merged', blocks, doubled };
      }
      chunks = twoWay();
      basis = 'none';
      if (!chunks.some((chunk) => chunk.kind === 'difference')) {
        // Same text, different histories: Yjs would still mix them, so ask about the whole page
        chunks = [{ kind: 'difference', base: [], mine, other: others }];
      }
    }
    return {
      kind: 'differences',
      basis,
      chunks,
      others: chunks.flatMap((chunk) => (chunk.kind === 'clean' ? chunk.blocks : chunk.other)),
      mine: chunks.flatMap((chunk) => (chunk.kind === 'clean' ? chunk.blocks : chunk.mine)),
      doubled,
    };
  } catch (error) {
    if (error instanceof UnmergeableError) return { kind: 'unreadable' };
    throw error;
  }
}
