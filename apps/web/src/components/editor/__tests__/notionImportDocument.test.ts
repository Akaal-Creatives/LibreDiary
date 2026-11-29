/**
 * The Notion import builds Yjs state on the server. This test loads that state
 * the way the collaborative editor does (y-tiptap) into the editor's real node
 * set, so a node or attribute the editor cannot hold fails here, not in use.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import { Editor, getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { Table } from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { CodeBlockLowlightExtension } from '../extensions/CodeBlockLowlight';
import { ImageUploadExtension } from '../extensions/ImageUploadExtension';
// The server's encoder, the code that writes Template.yjsState.
import {
  tiptapJsonToYjsState,
  type TiptapNode,
} from '../../../../../server/src/utils/tiptap-to-yjs';

const GOLDEN = join(
  process.cwd(),
  '../server/src/modules/templates/notion-import/__tests__/fixtures/weekly-plan.expected.json'
);

// The same node set TiptapEditor.vue registers for these types.
const extensions = [
  StarterKit.configure({ heading: { levels: [1, 2, 3, 4, 5, 6] }, codeBlock: false, link: false }),
  Link.configure({ openOnClick: false }),
  CodeBlockLowlightExtension,
  Table,
  TableRow,
  TableHeader,
  TableCell,
  TaskList,
  TaskItem.configure({ nested: true }),
  ImageUploadExtension,
];

let editor: Editor | null = null;
afterEach(() => editor?.destroy());

function loadAsEditor(doc: TiptapNode) {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, new Uint8Array(tiptapJsonToYjsState(doc)));
  const schema = getSchema(extensions);
  const root = yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment('default'), schema);
  root.check(); // throws if any node breaks the schema
  editor = new Editor({ extensions, content: root.toJSON() });
  return { root, html: editor.getHTML() };
}

describe('imported Notion page in the editor', () => {
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as TiptapNode;

  it('keeps every block through the Yjs round trip', () => {
    const { root } = loadAsEditor(golden);
    expect(root.toJSON().content.map((n: { type: string }) => n.type)).toEqual(
      golden.content!.map((n) => n.type)
    );
  });

  it('renders headings, lists, task state, tables, code and the image', () => {
    const { html } = loadAsEditor(golden);
    expect(html).toContain('<h2>Goals</h2>');
    expect(html).toMatch(/<ul><li><p>Ship the <strong>import<\/strong> feature<\/p><\/li>/);
    expect(html).toContain('<ol>');
    expect(html).toMatch(/<li data-checked="true"[^>]*>/);
    expect(html).toMatch(/<li data-checked="false"[^>]*>/);
    expect(html).toContain('<tr><th><p>Day</p></th><th><p>Focus</p></th></tr>');
    expect(html).toContain('<code>deep work</code>');
    expect(html).toMatch(
      /<pre><code class="language-js">console\.log\('week 48'\);<\/code><\/pre>/
    );
    expect(html).toMatch(/<img[^>]*src="\/uploads\/org-1\/board\.png"[^>]*alt="Team board"/);
    expect(html).toContain('<s>old</s>');
    expect(html).toMatch(/<a [^>]*href="https:\/\/www\.notion\.so\/help"/);
    expect(html).toContain('Owner: Sam Okafor<br>Status: Draft');
  });
});
