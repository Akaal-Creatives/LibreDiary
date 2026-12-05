// @vitest-environment jsdom
// Every node the editor writes must open again as editable: a false "this
// content cannot be kept" would leave the page read-only for good.
import { describe, it, expect } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import TiptapEditor from '../TiptapEditor.vue';

const text = (value: string, marks?: object[]) => ({ type: 'text', text: value, marks });
const p = (...content: object[]) => ({ type: 'paragraph', content });
const cell = (type: string, value: string) => ({ type, content: [p(text(value))] });

const NODES: Record<string, object> = {
  heading: { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
  marks: p(
    text('bold', [{ type: 'bold' }]),
    text('link', [{ type: 'link', attrs: { href: 'https://example.com/?a=1&b=2' } }]),
    text('sup', [{ type: 'superscript' }]),
    text('sub', [{ type: 'subscript' }]),
    text('code', [{ type: 'code' }])
  ),
  lists: { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('item'))] }] },
  tasks: {
    type: 'taskList',
    content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(text('done'))] }],
  },
  table: {
    type: 'table',
    content: [
      { type: 'tableRow', content: [cell('tableHeader', 'h')] },
      { type: 'tableRow', content: [cell('tableCell', 'c')] },
    ],
  },
  quote: { type: 'blockquote', content: [p(text('quote'))] },
  codeBlock: { type: 'codeBlock', attrs: { language: 'js' }, content: [text('a\n\nb')] },
  callout: { type: 'callout', content: [p(text('note'))] },
  toggle: {
    type: 'toggle',
    content: [
      { type: 'toggleSummary', content: [text('more')] },
      { type: 'toggleContent', content: [p(text('hidden'))] },
    ],
  },
  toc: { type: 'tableOfContents' },
  image: { type: 'image', attrs: { src: '/api/v1/uploads/a.png', alt: 'a' } },
  embed: {
    type: 'embed',
    attrs: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', provider: 'youtube' },
  },
  mermaid: { type: 'mermaidDiagram', attrs: { code: 'graph TD; A-->B' } },
  chart: { type: 'chartBlock' },
  math: { type: 'mathBlock', attrs: { latex: 'a < b' } },
  pdf: { type: 'pdfBlock', attrs: { src: '/api/v1/uploads/a.pdf' } },
  rule: { type: 'horizontalRule' },
  break: p(text('a'), { type: 'hardBreak' }, text('b')),
};

async function open(modelValue: string) {
  setActivePinia(createPinia());
  const wrapper = mount(TiptapEditor, {
    props: { modelValue },
    global: { plugins: [i18n], stubs: { Teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

describe('editor output opened again', () => {
  it.each(Object.entries(NODES))('stays editable and unchanged: %s', async (_name, node) => {
    const first = await open('');
    first.vm.editor!.commands.setContent({ type: 'doc', content: [node, p(text('end'))] });
    const html = first.vm.editor!.getHTML();
    first.unmount();
    // The node was really written
    expect(html).not.toBe('<p>end</p>');

    const second = await open(html);

    expect(second.emitted('unsupported-content')).toBeUndefined();
    expect(second.vm.editor!.getHTML()).toBe(html);
    second.unmount();
  });
});
