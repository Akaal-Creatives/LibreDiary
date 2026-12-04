import { describe, it, expect, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { EmbedExtension } from '../EmbedExtension';
import EmbedNodeView from '../EmbedNodeView.vue';

const HOSTILE = 'javascript:alert(1)';
const URL_OK = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const DERIVED = 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ';
const URL_BAD = 'https://evil.example/page';

function mountView(url: string | null, embedUrl: string | null) {
  return mount(EmbedNodeView, {
    props: {
      node: { attrs: { url, embedUrl, provider: 'youtube' } },
      updateAttributes: () => {},
      editor: { isEditable: false },
    },
    global: { stubs: { NodeViewWrapper: { template: '<div><slot /></div>' } } },
  });
}

describe('EmbedNodeView ignores the stored embedUrl', () => {
  it.each([HOSTILE, 'https://evil.example/frame', null])(
    'renders the URL derived from url when embedUrl is %s',
    (stored) => {
      const wrapper = mountView(URL_OK, stored);
      expect(wrapper.get('iframe').attributes('src')).toBe(DERIVED);
    }
  );

  it.each([URL_BAD, HOSTILE, null])('renders no iframe when url is %s', (url) => {
    const wrapper = mountView(url, HOSTILE);
    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(wrapper.find('input').exists()).toBe(true);
  });

  it('offers no way back to a preview when url gives nothing to embed', async () => {
    const wrapper = mountView(URL_BAD, DERIVED);

    await wrapper.get('input').trigger('keydown', { key: 'Escape' });

    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(wrapper.find('.embed-cancel-btn').exists()).toBe(false);
  });

  it('follows later attribute changes by url, not by embedUrl', async () => {
    const wrapper = mountView(URL_OK, DERIVED);

    await wrapper.setProps({
      node: { attrs: { url: URL_BAD, embedUrl: HOSTILE, provider: 'youtube' } },
    });
    expect(wrapper.find('iframe').exists()).toBe(false);

    await wrapper.setProps({
      node: { attrs: { url: URL_OK, embedUrl: HOSTILE, provider: 'youtube' } },
    });
    expect(wrapper.get('iframe').attributes('src')).toBe(DERIVED);
  });
});

describe('EmbedExtension ignores the stored embedUrl', () => {
  let editor: Editor | null = null;

  afterEach(() => {
    editor?.destroy();
    editor = null;
  });

  function createEditor(content: string | object): Editor {
    editor = new Editor({ extensions: [StarterKit, EmbedExtension], content });
    return editor;
  }

  it.each([
    [URL_OK, DERIVED],
    [URL_BAD, null],
  ])('derives embedUrl from url %s when it parses HTML', (url, expected) => {
    const parsed = createEditor(
      `<div data-type="embed" url="${url}" embedurl="${HOSTILE}"></div>`
    ).state.doc.child(0);

    expect(parsed.type.name).toBe('embed');
    expect(parsed.attrs['embedUrl']).toBe(expected);
  });

  it.each([
    [URL_OK, DERIVED],
    [URL_BAD, undefined],
    [null, undefined],
  ])('derives the rendered embedurl from url %s', (url, expected) => {
    const html = createEditor({
      type: 'doc',
      content: [{ type: 'embed', attrs: { url, embedUrl: HOSTILE } }],
    }).getHTML();
    const rendered = new DOMParser().parseFromString(html, 'text/html').querySelector('div');

    expect(rendered?.getAttribute('embedurl') ?? undefined).toBe(expected);
    expect(html).not.toContain(HOSTILE);
  });
});
