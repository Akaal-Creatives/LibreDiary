// @vitest-environment jsdom
// Saved page HTML is loaded into the editor and saved again on every edit, so
// the round trip must not change it.
import { describe, it, expect, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import TiptapEditor from '../TiptapEditor.vue';

const FOOTNOTES =
  '<p>Claim<sup data-footnote-ref="" class="footnote-ref" footnoteid="fn-1" label="1">1</sup> and x<sup>2</sup></p>' +
  '<div data-footnote-content="" class="footnote-content" footnoteid="fn-1" label="1">' +
  '<span class="footnote-label">[1] </span><span class="footnote-text">The source</span></div>';

let wrapper: ReturnType<typeof mountEditor> | null = null;

function mountEditor(modelValue: string, props: Record<string, unknown> = {}) {
  setActivePinia(createPinia());
  return mount(TiptapEditor, {
    props: { modelValue, ...props },
    global: { plugins: [i18n], stubs: { Teleport: true } },
  });
}

async function open(html: string) {
  wrapper = mountEditor(html);
  await flushPromises();
  return wrapper;
}

const editorOf = (w: ReturnType<typeof mountEditor>) => w.vm.editor!;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe('saved HTML in the editor', () => {
  it('keeps footnotes over two round trips', async () => {
    const first = editorOf(await open(FOOTNOTES));
    const json = first.getJSON();
    const once = first.getHTML();
    wrapper!.unmount();
    const second = editorOf(await open(once));

    expect(second.getJSON()).toEqual(json);
    expect(second.getHTML()).toBe(once);
    expect(once).toContain('data-footnote-ref');
    expect(second.state.doc.textContent).toContain('The source');
    expect(second.state.doc.textContent).not.toContain('[1]');
    // An ordinary superscript stays one
    expect(once).toContain('<sup>2</sup>');
  });

  it('does not read saved HTML as Markdown after a blank line in a code block', async () => {
    const html = '<p>a</p><pre><code>x\n\n**y** _z_</code></pre><p>tail</p>';
    const editor = editorOf(await open(html));

    expect(editor.getHTML()).toContain('x\n\n**y** _z_</code></pre><p>tail</p>');
  });

  it('opens without reporting a change, and cannot be undone to blank', async () => {
    const w = await open('<p>Saved body</p>');
    editorOf(w).commands.undo();
    await flushPromises();

    expect(editorOf(w).getText()).toBe('Saved body');
    expect(w.emitted('update:modelValue')).toBeUndefined();
    expect(w.emitted('unsupported-content')).toBeUndefined();
  });

  it('is read-only and reports content it would lose', async () => {
    const w = await open('<p>Kept</p><iframe src="https://example.com">Lost text</iframe>');

    expect(w.emitted('unsupported-content')).toHaveLength(1);
    expect(editorOf(w).isEditable).toBe(false);
  });

  it('reports text it would lose, with no element to count', async () => {
    const w = await open('<p>Kept</p><style>Lost text</style>');

    expect(w.emitted('unsupported-content')).toHaveLength(1);
  });

  it('does not rewrite the document when Markdown view is only looked at', async () => {
    const w = await open(FOOTNOTES);
    w.vm.toggleEditorMode();
    w.vm.toggleEditorMode();
    await flushPromises();

    expect(w.emitted('update:modelValue')).toBeUndefined();
  });
});
