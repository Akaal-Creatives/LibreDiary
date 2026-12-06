/**
 * Text that exists only on this device: a device copy of the page, or a draft
 * the server never got. It is shown for the user to copy, never applied.
 */

import * as Y from 'yjs';
import { YJS_FIELD } from './seedYDoc';

const squash = (text: string) => text.replace(/\s+/g, '');

/** The text blocks under a Yjs XML node, in order. */
function blocksOf(node: Y.XmlFragment | Y.XmlElement): string[] {
  const blocks: string[] = [];
  let line = '';
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) {
      const delta = child.toDelta() as { insert: unknown }[];
      line += delta.map((op) => (typeof op.insert === 'string' ? op.insert : '')).join('');
    } else if (child instanceof Y.XmlElement) {
      blocks.push(line, ...blocksOf(child));
      line = '';
    }
  }
  blocks.push(line);
  return blocks.filter((block) => block.trim());
}

/** The words of the body in a Yjs document, one block on each line. */
export const docText = (doc: Y.Doc) => blocksOf(doc.getXmlFragment(YJS_FIELD)).join('\n');

export function htmlText(html: string): string {
  const { body } = new DOMParser().parseFromString(
    // Keep the blocks apart in the text
    html.replace(/<\/(p|h[1-6]|li|pre|div|tr|blockquote)>/g, '$&\n'),
    'text/html'
  );
  return (body.textContent ?? '').trim();
}

/**
 * The text of the device copy, or null when it has none or the saved text
 * already holds all of it. `savedHtml` null: the saved text is not known.
 */
export function heldDocText(doc: Y.Doc, savedHtml: string | null): string | null {
  const blocks = blocksOf(doc.getXmlFragment(YJS_FIELD));
  const saved = savedHtml === null ? '' : squash(htmlText(savedHtml));
  if (blocks.every((block) => saved.includes(squash(block)))) return null;
  return blocks.join('\n');
}
