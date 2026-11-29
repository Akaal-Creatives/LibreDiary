import * as Y from 'yjs';
import { createDocument } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { prosemirrorToYXmlFragment } from '@tiptap/y-tiptap';

/** XML fragment that @tiptap/extension-collaboration binds to by default. */
export const YJS_FIELD = 'default';

const EMPTY_HTML = new Set(['', '<p></p>', '<p><br></p>']);

export function isEmptyHtml(html: string): boolean {
  return EMPTY_HTML.has(html.trim());
}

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

/**
 * Write saved HTML into an empty collaborative Yjs doc.
 *
 * Used when the server has no Yjs state for a page (yjsState is NULL or has
 * no text) but the page still has htmlContent. The HTML is parsed with the
 * editor's own schema, so no node type is lost. The client that seeds sends
 * the update to the server, which persists it as yjsState.
 *
 * Returns true if the doc was seeded, false if it already had content or the
 * HTML is empty.
 */
export function seedYDocFromHtml(ydoc: Y.Doc, schema: Schema, html: string): boolean {
  if (isEmptyHtml(html)) return false;

  const fragment = ydoc.getXmlFragment(YJS_FIELD);
  if (fragment.length > 0) return false;

  const seedDoc = new Y.Doc();
  seedDoc.clientID = seedClientId(html);
  try {
    prosemirrorToYXmlFragment(createDocument(html, schema), seedDoc.getXmlFragment(YJS_FIELD));
    const update = Y.encodeStateAsUpdate(seedDoc);

    let seeded = false;
    ydoc.transact(() => {
      // Check again inside the transaction: a remote update may have filled it
      if (fragment.length > 0) return;
      Y.applyUpdate(ydoc, update);
      seeded = true;
    });
    return seeded;
  } finally {
    seedDoc.destroy();
  }
}
