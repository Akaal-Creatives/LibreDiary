/** XML fragment that @tiptap/extension-collaboration binds to by default. */
export const YJS_FIELD = 'default';

/**
 * FNV-1a 32-bit hash of the HTML, used as the Yjs clientID of the seed.
 * Two clients that seed the same HTML make the same Yjs items (same clientID,
 * same clocks), so when their updates meet, Yjs keeps one copy, not two.
 */
export function seedClientId(html: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < html.length; i++) {
    hash ^= html.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
