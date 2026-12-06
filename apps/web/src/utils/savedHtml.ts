/**
 * The saved htmlContent of a page, loaded into the editor. It is parsed as
 * HTML with the editor schema: the Markdown extension would re-read it as
 * Markdown and change it (for example after a blank line in a code block).
 */

import { createDocument, type Editor } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';

/**
 * Whether a newline in a text outside code blocks shows that the HTML was laid
 * out by hand or by a converter. The editor writes none: its spaces are text.
 */
function isLaidOut(html: string): boolean {
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  body.querySelectorAll('pre').forEach((el) => el.remove());
  return !!body.textContent?.includes('\n');
}

/** Parse the saved htmlContent of a page into a document of the editor schema. */
export function parseSavedHtml(html: string, schema: Schema) {
  return createDocument(html, schema, isLaidOut(html) ? {} : { preserveWhitespace: true });
}

/** Replace the editor document, outside the undo history and with no update event. */
export function loadSavedHtml(editor: Editor, html: string): void {
  const doc = parseSavedHtml(html, editor.schema);
  editor.view.dispatch(
    editor.state.tr
      .replaceWith(0, editor.state.doc.content.size, doc.content)
      .setMeta('addToHistory', false)
      .setMeta('preventUpdate', true)
  );
}

function parseBody(html: string): HTMLElement {
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  // Drawn from the footnote attributes, so it may be absent in the saved HTML
  body.querySelectorAll('span.footnote-label').forEach((label) => label.remove());
  return body;
}

const textOf = (body: HTMLElement) => (body.textContent ?? '').replace(/\s+/g, '');

/** The things a schema can drop without changing the text. */
function parts(body: HTMLElement): string[] {
  const found: string[] = [];
  body.querySelectorAll('img, a[href], [data-type], table, pre, iframe, video').forEach((el) => {
    const key = el.getAttribute('data-type') ?? el.getAttribute('src') ?? el.getAttribute('href');
    // A link split over several text runs is still one link
    const part = `${el.tagName} ${key ?? ''}`;
    if (el.tagName !== 'A' || !found.includes(part)) found.push(part);
  });
  return found;
}

/**
 * False when saving `rendered` over `saved` would lose text or elements: the
 * editor must then not save.
 */
export function keepsSavedContent(saved: string, rendered: string): boolean {
  const before = parseBody(saved);
  const after = parseBody(rendered);
  if (textOf(before) !== textOf(after)) return false;
  const left = parts(after);
  return parts(before).every((part) => {
    const index = left.indexOf(part);
    if (index === -1) return false;
    left.splice(index, 1);
    return true;
  });
}

/** Length of a Yjs update that holds nothing. */
const EMPTY_STATE_BYTES = 2;

/**
 * A duplicated, templated or imported page has no htmlContent: its text is only
 * in yjsState, which arrives as JSON (a Buffer, or one key for each byte).
 */
export function isOnlyInYjsState(page: { htmlContent?: string | null; yjsState?: unknown }) {
  const { htmlContent, yjsState } = page;
  if (htmlContent != null || typeof yjsState !== 'object' || yjsState === null) return false;
  const bytes = 'data' in yjsState && Array.isArray(yjsState.data) ? yjsState.data : yjsState;
  return Object.keys(bytes).length > EMPTY_STATE_BYTES;
}
