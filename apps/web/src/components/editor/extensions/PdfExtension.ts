import { Node, mergeAttributes } from '@tiptap/core';
import type { ChainedCommands } from '@tiptap/core';
import { VueNodeViewRenderer } from '@tiptap/vue-3';
import type { Component } from 'vue';
import type * as Y from 'yjs';
import { DEFAULT_PDF_BLOCK_ATTRS } from '@librediary/shared';
import type { PdfBlockAttrs } from '@librediary/shared';
import PdfNodeView from './pdf/PdfNodeView.vue';

/** attr name -> HTML data attribute, so HTML and Markdown (html: true) round-trip. */
function dataAttr<K extends keyof PdfBlockAttrs>(name: K, html: string) {
  return {
    default: DEFAULT_PDF_BLOCK_ATTRS[name],
    parseHTML: (el: HTMLElement) => el.getAttribute(html) ?? DEFAULT_PDF_BLOCK_ATTRS[name],
    renderHTML: (attrs: Record<string, unknown>) =>
      attrs[name] == null ? {} : { [html]: String(attrs[name]) },
  };
}

/**
 * PDF block: shows an uploaded PDF with drawing annotations per page. The node
 * keeps only the file id and name; the bytes load at view time through the
 * files API, so the org access check applies. Annotations live in the page's
 * Y.Doc under `{fileId}:{pageNumber}`.
 */
export const PdfExtension = Node.create({
  name: 'pdfBlock',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addOptions() {
    return {
      /** The page's shared Y.Doc; annotations sync through it. */
      ydoc: null as Y.Doc | null,
      /** The page the editor shows; page comments on a PDF need it. */
      pageId: null as string | null,
    };
  },

  addAttributes() {
    return {
      fileId: dataAttr('fileId', 'data-file-id'),
      fileName: dataAttr('fileName', 'data-file-name'),
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="pdfBlock"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'pdfBlock' })];
  },

  addNodeView() {
    return VueNodeViewRenderer(PdfNodeView as Component, {
      // The block owns its DOM. A text selection on a PDF page must stay a
      // native selection; the editor must not turn it into a node selection.
      ignoreMutation: () => true,
    });
  },

  // @ts-expect-error — custom command type not in tiptap's RawCommands interface
  addCommands() {
    return {
      insertPdfBlock:
        () =>
        ({ chain }: { chain: () => ChainedCommands }) =>
          chain()
            .insertContent({ type: 'pdfBlock', attrs: { ...DEFAULT_PDF_BLOCK_ATTRS } })
            .run(),
    };
  },
});
