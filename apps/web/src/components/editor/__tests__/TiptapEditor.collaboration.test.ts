import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/vue-3';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import TiptapEditor from '../TiptapEditor.vue';
import { i18n } from '@/i18n';

/** The parts of a provider and its awareness that the caret extension uses. */
function fakeProvider(doc: Y.Doc): HocuspocusProvider {
  const states = new Map<number, Record<string, unknown>>([[doc.clientID, {}]]);
  const awareness = {
    doc,
    clientID: doc.clientID,
    states,
    getStates: () => states,
    getLocalState: () => states.get(doc.clientID),
    setLocalStateField: (field: string, value: unknown) => {
      states.set(doc.clientID, { ...states.get(doc.clientID), [field]: value });
    },
    on: vi.fn(),
    off: vi.fn(),
  };
  return { awareness, setAwarenessField: vi.fn() } as unknown as HocuspocusProvider;
}

let wrapper: VueWrapper | null = null;

function mountEditor(props: Record<string, unknown>) {
  wrapper = mount(TiptapEditor, {
    props: { collaborative: true, ...props },
    global: { plugins: [i18n] },
  });
  return wrapper;
}

const editorOf = (mounted: VueWrapper) => (mounted.vm as unknown as { editor: Editor }).editor;
const extensionNames = (mounted: VueWrapper) =>
  editorOf(mounted).extensionManager.extensions.map((extension) => extension.name);

describe('TiptapEditor — collaboration provider', () => {
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('adds remote carets when the provider arrives after the doc', async () => {
    const ydoc = new Y.Doc();
    const mounted = mountEditor({ ydoc: null, provider: null });
    await flushPromises();

    await mounted.setProps({ ydoc });
    await flushPromises();
    expect(extensionNames(mounted)).toContain('collaboration');
    expect(extensionNames(mounted)).not.toContain('collaborationCaret');

    await mounted.setProps({ provider: fakeProvider(ydoc) });
    await flushPromises();
    expect(extensionNames(mounted)).toContain('collaborationCaret');
  });

  it('keeps the doc content and does not write the htmlContent into it', async () => {
    const ydoc = new Y.Doc();
    const mounted = mountEditor({ ydoc, modelValue: '<p>from the page record</p>' });
    await flushPromises();

    await mounted.setProps({ provider: fakeProvider(ydoc) });
    await flushPromises();

    expect(editorOf(mounted).getText()).toBe('');
    expect(ydoc.getXmlFragment('default').toString()).not.toContain('page record');
  });

  it('keeps the editor when the provider goes away', async () => {
    const ydoc = new Y.Doc();
    const mounted = mountEditor({ ydoc, provider: fakeProvider(ydoc) });
    await flushPromises();
    const editor = editorOf(mounted);

    await mounted.setProps({ provider: null });
    await flushPromises();

    expect(editorOf(mounted)).toBe(editor);
  });

  it('never rebuilds a non-collaborative editor when a doc or provider arrives', async () => {
    const mounted = mountEditor({ collaborative: false, modelValue: '<p>Saved text</p>' });
    await flushPromises();
    const editor = editorOf(mounted);
    const ydoc = new Y.Doc();

    await mounted.setProps({ ydoc, provider: fakeProvider(ydoc) });
    await flushPromises();

    expect(editorOf(mounted)).toBe(editor);
    expect(editor.getText()).toBe('Saved text');
    expect(extensionNames(mounted)).not.toContain('collaboration');
  });
});
