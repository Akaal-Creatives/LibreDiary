/** Whether one Yjs document holds another one, for the checks before a sync. */
import * as Y from 'yjs';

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
