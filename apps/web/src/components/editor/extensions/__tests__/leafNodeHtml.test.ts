import { describe, it, expect, afterEach } from 'vitest';
import { Editor } from '@tiptap/core';
import type { AnyExtension, JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { EmbedExtension } from '../EmbedExtension';
import { MathBlockExtension } from '../MathBlockExtension';
import { MermaidExtension } from '../MermaidExtension';

/** A content hole (0) in the DOM spec of a leaf node makes getHTML() throw. */
const cases: Array<{ name: string; extension: AnyExtension; node: JSONContent }> = [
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
  },
  {
    name: 'empty embed',
    extension: EmbedExtension,
    node: { type: 'embed', attrs: { url: null, embedUrl: null, provider: null } },
  },
  {
    name: 'math',
    extension: MathBlockExtension,
    node: { type: 'mathBlock', attrs: { latex: 'a < b \\\\ "c" & d' } },
  },
  {
    name: 'mermaid',
    extension: MermaidExtension,
    node: { type: 'mermaidDiagram', attrs: { code: 'graph TD;\n    A-->B["<x>"]' } },
  },
];

describe('leaf block nodes serialise to HTML', () => {
  let editor: Editor | null = null;

  afterEach(() => {
    editor?.destroy();
    editor = null;
  });

  it.each(cases)('$name parses back from getHTML() to the same node', ({ extension, node }) => {
    editor = new Editor({
      extensions: [StarterKit, extension],
      content: { type: 'doc', content: [node] },
    });
    const before = editor.state.doc.child(0).toJSON();

    const html = editor.getHTML();
    editor.commands.setContent(html);

    expect(editor.state.doc.child(0).toJSON()).toEqual(before);
  });
});
