// @vitest-environment jsdom
// The state of a page becomes its saved text only when the editor holds all of it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { keepsSavedContent } from '@/utils/savedHtml';
import { yjsStateToHtml } from '../yjs-to-html';
// The server's encoder and seed data: the code that writes these states
import { tiptapJsonToYjsState, type TiptapNode } from '../../../../server/src/utils/tiptap-to-yjs';
import { BUILTIN_TEMPLATES } from '../../../../server/src/modules/templates/builtin-templates';

const GOLDEN = join(
  process.cwd(),
  '../server/src/modules/templates/notion-import/__tests__/fixtures/weekly-plan.expected.json'
);

let wrapper: VueWrapper;
let schema: Schema;
const editor = () =>
  (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor as NonNullable<
    InstanceType<typeof TiptapEditor>['editor']
  >;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  schema = editor().schema;
});
afterAll(() => wrapper.unmount());

const text = (value: string, marks?: TiptapNode['marks']): TiptapNode => ({
  type: 'text',
  text: value,
  marks,
});
const p = (...content: TiptapNode[]): TiptapNode => ({ type: 'paragraph', content });
const doc = (...content: TiptapNode[]): TiptapNode => ({ type: 'doc', content });

/** The state as the collaborative editor wrote it. */
function editorState(...content: object[]): Uint8Array {
  return Y.encodeStateAsUpdate(prosemirrorJSONToYDoc(schema, { type: 'doc', content }, 'default'));
}

/** What the page view loads after the save. */
function reopened(html: string): string {
  editor().commands.setContent(html);
  return editor().getHTML();
}

const NODES: Record<string, object> = {
  callout: { type: 'callout', attrs: { type: 'warning' }, content: [p(text('note'))] },
  toggle: {
    type: 'toggle',
    content: [
      { type: 'toggleSummary', content: [text('more')] },
      { type: 'toggleContent', content: [p(text('hidden'))] },
    ],
  },
  footnote: p(text('a'), {
    type: 'footnoteReference',
    attrs: { id: 'fn-1', label: '1' },
  }),
  math: { type: 'mathBlock', attrs: { latex: 'a < b' } },
  mermaid: { type: 'mermaidDiagram', attrs: { code: 'graph TD; A-->B' } },
  embed: {
    type: 'embed',
    attrs: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', provider: 'youtube' },
  },
  image: { type: 'image', attrs: { src: '/api/v1/uploads/a.png', alt: 'a' } },
  table: {
    type: 'table',
    content: [
      { type: 'tableRow', content: [{ type: 'tableHeader', content: [p(text('h'))] }] },
      { type: 'tableRow', content: [{ type: 'tableCell', content: [p(text('c'))] }] },
    ],
  },
  tasks: {
    type: 'taskList',
    content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(text('done'))] }],
  },
  code: { type: 'codeBlock', attrs: { language: 'js' }, content: [text('a\n\n  b')] },
  marks: p(
    text('both', [{ type: 'bold' }, { type: 'italic' }]),
    text(' link', [{ type: 'link', attrs: { href: 'https://example.com/' } }])
  ),
  spaces: p(text('two  spaces '), { type: 'hardBreak' }, text(' after')),
};

describe('yjsStateToHtml', () => {
  it.each(BUILTIN_TEMPLATES.map((t) => [t.name, t.content] as const))(
    'converts the built-in template %s',
    (_name, content) => {
      const html = yjsStateToHtml(new Uint8Array(tiptapJsonToYjsState(content)), schema);

      expect(html).not.toBeNull();
      expect(keepsSavedContent(html!, reopened(html!))).toBe(true);
    }
  );

  it('converts a page of a Notion import', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as TiptapNode;

    const html = yjsStateToHtml(new Uint8Array(tiptapJsonToYjsState(golden)), schema);

    expect(html).toContain('<h2>Goals</h2>');
    expect(html).toContain('src="/uploads/org-1/board.png"');
    expect(html).toMatch(/<li data-checked="true"/);
  });

  it.each(Object.entries(NODES))('keeps what the editor wrote: %s', (_name, node) => {
    const html = yjsStateToHtml(editorState(node, p(text('end'))), schema);

    expect(html).not.toBeNull();
    expect(keepsSavedContent(html!, reopened(html!))).toBe(true);
  });

  it('gives an empty body for a state with no body text', () => {
    const only = new Y.Doc();
    only.getMap('annotations').set('a', { type: 'path' });

    expect(yjsStateToHtml(Y.encodeStateAsUpdate(only), schema)).toBe('<p></p>');
  });

  it.each(['pdfHighlights', 'pdfMarginNotes'])('converts a page that also holds %s', (root) => {
    const state = new Y.Doc();
    Y.applyUpdate(state, editorState(p(text('body'))));
    state.getMap(root).set('file-1', 'note');

    expect(yjsStateToHtml(Y.encodeStateAsUpdate(state), schema)).toBe('<p>body</p>');
  });

  const para = (value: string) => p(text(value));
  const link = { type: 'link', attrs: { href: 'https://example.com/' } };

  it.each<[string, TiptapNode]>([
    ['a node the editor does not know', doc(para('a'), { type: 'poll', content: [para('b')] })],
    ['an empty node the editor does not know', doc(para('a'), { type: 'poll' })],
    ['a mark the editor does not know', doc(p(text('a', [{ type: 'glow' }])))],
    [
      'an attribute the editor does not know',
      doc({ type: 'paragraph', attrs: { author: 'x' }, content: [text('a')] }),
    ],
    ['text where the schema allows none', doc({ type: 'horizontalRule', content: [text('a')] })],
    ['an inline node as a block', doc(text('loose', [link]))],
    ['a line break stored as text', doc(para('one\ntwo'))],
  ])('refuses %s', (_name, content) => {
    expect(yjsStateToHtml(new Uint8Array(tiptapJsonToYjsState(content)), schema)).toBeNull();
  });

  it.each<[string, (state: Y.Doc) => void]>([
    ['a canvas', (state) => state.getMap('canvas-elements').set('e', { type: 'rect' })],
    [
      'content in a field this converter does not read',
      (state) => {
        state.getText('notes').insert(0, 'kept elsewhere');
      },
    ],
  ])('refuses %s', (_name, write) => {
    const state = new Y.Doc();
    write(state);

    expect(yjsStateToHtml(Y.encodeStateAsUpdate(state), schema)).toBeNull();
  });

  it('refuses a state with a part missing', () => {
    const source = new Y.Doc();
    source.getText('notes').insert(0, 'first');
    const before = Y.encodeStateVector(source);
    source.getText('notes').insert(5, ' second');

    expect(yjsStateToHtml(Y.encodeStateAsUpdate(source, before), schema)).toBeNull();
  });

  it('refuses bytes that are not a state', () => {
    expect(yjsStateToHtml(new Uint8Array([9, 9, 9, 9, 9]), schema)).toBeNull();
  });

  it('leaves the given bytes as they are', () => {
    const state = editorState(p(text('a')));
    const copy = new Uint8Array(state);

    yjsStateToHtml(state, schema);

    expect(state).toEqual(copy);
  });
});
