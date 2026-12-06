// @vitest-environment jsdom
// Phase 33 builds Yjs documents from htmlContent: what the editor holds must
// survive getHTML() and a parse of that HTML, node for node.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import type { Editor, JSONContent } from '@tiptap/core';
import { createPinia } from 'pinia';
import type * as VueI18n from 'vue-i18n';
import TiptapEditor from '../TiptapEditor.vue';
import { parseSavedHtml } from '@/utils/savedHtml';

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof VueI18n>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

let wrapper: VueWrapper | null = null;
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

async function editorWith(content: JSONContent[]): Promise<Editor> {
  wrapper = mount(TiptapEditor, {
    props: { modelValue: '' },
    global: { plugins: [createPinia()], mocks: { $t: (key: string) => key } },
  });
  await flushPromises();
  const editor = (wrapper.vm as unknown as { editor: Editor }).editor;
  editor.commands.setContent({ type: 'doc', content });
  return editor;
}

const text = (value: string) => [{ type: 'text', text: value }];
const para = (value: string) => ({ type: 'paragraph', content: text(value) });

/** The document after getHTML() and the parse that loads a saved page. */
const roundTrip = (editor: Editor) =>
  parseSavedHtml(editor.getHTML(), editor.schema).toJSON() as JSONContent;

const cases: [string, JSONContent[]][] = [
  [
    'a footnote reference and its content',
    [
      {
        type: 'paragraph',
        content: [
          ...text('note'),
          { type: 'footnoteReference', attrs: { footnoteId: 'fn-1', label: '1' } },
        ],
      },
      { type: 'footnoteContent', attrs: { footnoteId: 'fn-1', label: '1' }, content: text('foot') },
    ],
  ],
  [
    'an empty footnote',
    [{ type: 'footnoteContent', attrs: { footnoteId: 'fn-1', label: '1' } }, para('after')],
  ],
  [
    'an embed',
    [
      {
        type: 'embed',
        attrs: {
          url: 'https://youtu.be/abcdefghijk',
          embedUrl: 'https://www.youtube-nocookie.com/embed/abcdefghijk',
          provider: 'youtube',
        },
      },
      para('after'),
    ],
  ],
  ['double and trailing spaces', [para('two  spaces and trailing ')]],
  [
    'a code block that ends with a newline',
    [{ type: 'codeBlock', attrs: { language: 'js' }, content: text('const a = 1;\n') }],
  ],
  [
    'the other block nodes',
    [
      { type: 'callout', content: [para('callout')] },
      {
        type: 'toggle',
        content: [
          { type: 'toggleSummary', content: text('sum') },
          { type: 'toggleContent', content: [para('hidden')] },
        ],
      },
      { type: 'mathBlock', attrs: { latex: 'a^2' } },
      { type: 'mermaidDiagram', attrs: { code: 'graph TD; A-->B' } },
      { type: 'image', attrs: { src: '/uploads/a.png', alt: 'a' } },
      {
        type: 'table',
        content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [para('c')] }] }],
      },
      {
        type: 'taskList',
        content: [{ type: 'taskItem', attrs: { checked: true }, content: [para('done')] }],
      },
      { type: 'blockquote', content: [para('q')] },
      { type: 'horizontalRule' },
      { type: 'tableOfContents' },
      { type: 'chartBlock' },
      { type: 'pdfBlock' },
      { type: 'paragraph' },
    ],
  ],
];

describe('saved HTML keeps what the editor holds', () => {
  it('adds no spaces for the layout of HTML that the editor did not write', async () => {
    const editor = await editorWith([para('x')]);
    const html = '<ul>\n  <li>\n    <p>one\n    two</p>\n  </li>\n</ul>\n<p>three</p>\n';

    const doc = parseSavedHtml(html, editor.schema);

    expect(doc.textBetween(0, doc.content.size, '|')).toBe('one two|three');
  });

  it.each(cases)('keeps %s', async (_label, content) => {
    const editor = await editorWith(content);

    expect(roundTrip(editor)).toEqual(editor.getJSON());
  });
});
