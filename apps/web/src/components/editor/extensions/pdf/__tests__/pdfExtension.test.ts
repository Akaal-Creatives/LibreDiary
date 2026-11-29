import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from 'tiptap-markdown';
import { PdfExtension } from '../../PdfExtension';

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function makeEditor(content: string | Record<string, unknown> = '') {
  editor = new Editor({
    extensions: [
      StarterKit,
      Markdown.configure({ html: true, tightLists: true, bulletListMarker: '-' }),
      PdfExtension,
    ],
    content,
  });
  return editor;
}

function pdfAttrs(e: Editor) {
  let found: Record<string, unknown> | null = null;
  e.state.doc.descendants((node) => {
    if (node.type.name === 'pdfBlock') found = { ...node.attrs };
  });
  return found;
}

describe('PdfExtension', () => {
  it('inserts an empty PDF block', () => {
    const e = makeEditor();
    (e.commands as unknown as { insertPdfBlock: () => boolean }).insertPdfBlock();
    expect(pdfAttrs(e)).toEqual({ fileId: null, fileName: null });
  });

  it('keeps only the file id and name, and round-trips them through HTML', () => {
    const e = makeEditor(
      '<div data-type="pdfBlock" data-file-id="file-1" data-file-name="Lease &amp; terms.pdf"></div>'
    );
    expect(pdfAttrs(e)).toEqual({ fileId: 'file-1', fileName: 'Lease & terms.pdf' });

    const html = e.getHTML();
    expect(html).toContain('data-file-id="file-1"');
    expect(html).not.toMatch(/src=|\/download/);

    const again = makeEditor(html);
    expect(pdfAttrs(again)).toEqual({ fileId: 'file-1', fileName: 'Lease & terms.pdf' });
  });

  it('round-trips through Markdown', () => {
    const e = makeEditor(
      '<div data-type="pdfBlock" data-file-id="file-1" data-file-name="a.pdf"></div>'
    );
    const md = (
      e.storage as unknown as { markdown: { getMarkdown: () => string } }
    ).markdown.getMarkdown();
    const again = makeEditor(md);
    expect(pdfAttrs(again)).toEqual({ fileId: 'file-1', fileName: 'a.pdf' });
  });
});

describe('lazy loading', () => {
  it('imports PDF.js only in pdfLoader.ts, and there only with import()', () => {
    const src = join(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__tests__') walk(path);
        } else if (/\.(ts|vue)$/.test(name)) {
          files.push(path);
        }
      }
    };
    walk(src);
    expect(files.length).toBeGreaterThan(50);

    for (const file of files) {
      const rel = relative(src, file);
      const code = readFileSync(file, 'utf8');
      // No value import of pdfjs-dist anywhere; type-only imports are erased
      expect(code, rel).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+['"]pdfjs-dist/m);
      if (!rel.endsWith('pdfLoader.ts')) {
        expect(code, rel).not.toMatch(/['"]pdfjs-dist/);
      }
    }
    const loader = readFileSync(join(src, 'components/editor/extensions/pdf/pdfLoader.ts'), 'utf8');
    expect(loader).toMatch(/import\(\s*'pdfjs-dist'\s*\)/);
    expect(loader).toMatch(/import\(\s*'pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?worker'\s*\)/);
  });
});
