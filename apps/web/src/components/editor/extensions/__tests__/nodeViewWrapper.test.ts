import { describe, it, expect, vi, afterEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import type { JSONContent, AnyExtension } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import { EmbedExtension } from '../EmbedExtension';
import { ImageUploadExtension } from '../ImageUploadExtension';
import { MathBlockExtension } from '../MathBlockExtension';
import { MermaidExtension } from '../MermaidExtension';

/**
 * VueNodeViewRenderer throws "Please use the NodeViewWrapper component" when a
 * node view's root element has no data-node-view-wrapper attribute. Each Vue
 * node view must render inside a real editor without that error.
 */

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const cases: Array<{ name: string; extension: AnyExtension; node: JSONContent; root: string }> = [
  {
    name: 'embed',
    extension: EmbedExtension,
    node: {
      type: 'embed',
      attrs: {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        provider: 'youtube',
      },
    },
    root: '.embed-block',
  },
  {
    name: 'image',
    extension: ImageUploadExtension,
    node: { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'A' } },
    root: '.image-node-view',
  },
  {
    name: 'math',
    extension: MathBlockExtension,
    node: { type: 'mathBlock', attrs: { latex: 'x^2' } },
    root: '.math-block',
  },
  {
    name: 'mermaid',
    extension: MermaidExtension,
    node: { type: 'mermaidDiagram', attrs: { code: 'graph TD; A-->B' } },
    root: '.mermaid-block',
  },
];

describe('Vue node views render inside a real editor', () => {
  let wrapper: VueWrapper | null = null;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(cases)(
    '$name node view has a NodeViewWrapper root',
    async ({ extension, node, root }) => {
      setActivePinia(createPinia());
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      const errors: unknown[] = [];
      const onError = (event: ErrorEvent) => errors.push(event.error);
      window.addEventListener('error', onError);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const Host = defineComponent({
        setup() {
          const editor = useEditor({
            extensions: [StarterKit, extension],
            content: { type: 'doc', content: [node] },
          });
          return () => (editor.value ? h(EditorContent, { editor: editor.value }) : null);
        },
      });

      try {
        wrapper = mount(Host, {
          attachTo: document.body,
          global: { config: { errorHandler: (err) => errors.push(err) } },
        });
        await flushPromises();
        await flushPromises();
      } finally {
        window.removeEventListener('error', onError);
      }

      const wrapperError = [...errors, ...consoleError.mock.calls.flat()].find((e) =>
        String(e instanceof Error ? e.message : e).includes('NodeViewWrapper')
      );
      expect(wrapperError).toBeUndefined();
      const el = wrapper.find(root);
      expect(el.exists()).toBe(true);
      expect(el.attributes('data-node-view-wrapper')).toBeDefined();
      warnings.mockRestore();
    }
  );
});
