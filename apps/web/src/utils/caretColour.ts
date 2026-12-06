/** Carets of other people. Six-digit hex, which y-prosemirror requires. */
const CARET_COLOURS = ['#b4443c', '#a35a00', '#557a5c', '#2b6f8f', '#4f5db3', '#8a4a9e'];

/** The same colour for the same user on every device. */
export function caretColour(userId: string): string {
  let hash = 0;
  for (const char of userId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return CARET_COLOURS[hash % CARET_COLOURS.length] as string;
}
