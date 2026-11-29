/**
 * Text offsets of a PDF page. The page text is the PDF.js text items joined
 * in order, with nothing between them; this is also the text of the text
 * layer, which makes one span per item. Offsets count characters (UTF-16
 * code units) of that string, so they stay the same at every zoom level.
 */

/** Start offset of each item, plus the total length at the end. */
export function itemStarts(items: readonly string[]): number[] {
  const starts = [0];
  for (const str of items) starts.push(starts[starts.length - 1]! + str.length);
  return starts;
}

export function pageText(items: readonly string[]): string {
  return items.join('');
}

/** Page offset of a point inside item `index`. Throws on a point that cannot exist. */
export function toPageOffset(starts: readonly number[], index: number, local: number): number {
  const start = starts[index];
  const next = starts[index + 1];
  if (start === undefined || next === undefined) {
    throw new RangeError(`No text item ${index} (page has ${starts.length - 1})`);
  }
  if (!Number.isInteger(local) || local < 0 || local > next - start) {
    throw new RangeError(`Offset ${local} is outside item ${index} (length ${next - start})`);
  }
  return start + local;
}

/** One item's share of a page range: characters [from, to) of item `index`. */
export interface TextPiece {
  index: number;
  from: number;
  to: number;
}

/** Split the page range [start, end) into pieces of the items it covers. */
export function rangePieces(starts: readonly number[], start: number, end: number): TextPiece[] {
  const total = starts[starts.length - 1] ?? 0;
  if (!(start >= 0 && end > start && end <= total)) return [];
  const pieces: TextPiece[] = [];
  for (let index = 0; index < starts.length - 1; index++) {
    const itemStart = starts[index]!;
    const itemEnd = starts[index + 1]!;
    if (itemEnd <= start || itemEnd === itemStart) continue;
    if (itemStart >= end) break;
    pieces.push({
      index,
      from: Math.max(start, itemStart) - itemStart,
      to: Math.min(end, itemEnd) - itemStart,
    });
  }
  return pieces;
}

/**
 * True when the stored range still holds the stored text. A replaced file can
 * move the text; such a highlight is not drawn.
 */
export function rangeMatches(text: string, start: number, end: number, expected: string): boolean {
  return text.slice(start, end) === expected;
}
