import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { TiptapNode } from '../../../../utils/tiptap-to-yjs.js';
import { notionMarkdownToTiptap, collectLinkTargets, type AssetRef } from '../notion-markdown.js';
import { notionHtmlToMarkdown } from '../notion-html.js';
import { parseCsv } from '../csv.js';
import { FIXTURES } from './helpers.js';

const WEEKLY = 'markdown/Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8.md';
const MEETING = 'html/Meeting Notes 0a1b2c3d4e5f60718293a4b5c6d7e8f9.html';
const read = (p: string) => readFileSync(path.join(FIXTURES, p), 'utf8');

/** Resolve like the importer: images to an upload URL, CSV to a table, pages to `page`. */
function fakeResolve(href: string): AssetRef {
  if (href.endsWith('.png')) return { kind: 'image', src: '/uploads/org-1/board.png' };
  if (href.endsWith('.csv')) {
    return {
      kind: 'table',
      rows: [
        ['Name', 'Status'],
        ['Write brief', 'Done'],
      ],
    };
  }
  if (href.endsWith('.md')) return { kind: 'page' };
  return { kind: 'missing' };
}

function convert(markdown: string) {
  const skipped: string[] = [];
  const result = notionMarkdownToTiptap(markdown, {
    resolve: fakeResolve,
    skip: (w) => skipped.push(w),
  });
  return { ...result, skipped };
}

const types = (doc: TiptapNode) => (doc.content ?? []).map((n) => n.type);

function find(node: TiptapNode, type: string): TiptapNode[] {
  const own = node.type === type ? [node] : [];
  return [...own, ...(node.content ?? []).flatMap((c) => find(c, type))];
}

describe('notionMarkdownToTiptap (Markdown export)', () => {
  const { title, doc, skipped } = convert(read(WEEKLY));

  it('takes the leading H1 as the title and leaves it out of the body', () => {
    expect(title).toBe('Weekly Plan');
    expect(find(doc, 'heading').every((h) => h.attrs?.level !== 1)).toBe(true);
  });

  it('keeps the block structure in order', () => {
    expect(types(doc)).toEqual([
      'paragraph',
      'heading',
      'bulletList',
      'orderedList',
      'taskList',
      'blockquote',
      'codeBlock',
      'horizontalRule',
      'table',
      'image',
      'table',
      'paragraph',
    ]);
    expect(skipped).toEqual([]);
  });

  it('keeps marks, nested lists and task state', () => {
    const marks = find(doc, 'text').flatMap((t) => (t.marks ?? []).map((m) => m.type));
    expect(marks).toEqual(expect.arrayContaining(['bold', 'italic', 'strike', 'code', 'link']));
    expect(find(doc, 'bulletList')).toHaveLength(2);
    expect(find(doc, 'taskItem').map((t) => t.attrs?.checked)).toEqual([true, false]);
  });

  it('turns property lines into hard breaks, not one long line', () => {
    expect(doc.content![0]).toEqual({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Owner: Sam Okafor' },
        { type: 'hardBreak' },
        { type: 'text', text: 'Status: Draft' },
      ],
    });
  });

  it('maps the image to the uploaded file and the CSV link to a table', () => {
    expect(find(doc, 'image')[0]!.attrs).toEqual({
      src: '/uploads/org-1/board.png',
      alt: 'Team board',
    });
    const csvTable = find(doc, 'table')[1]!;
    expect(find(csvTable, 'tableHeader')).toHaveLength(2);
    expect(find(csvTable, 'text').map((t) => t.text)).toEqual([
      'Name',
      'Status',
      'Write brief',
      'Done',
    ]);
  });

  it('drops links to sub-pages but keeps their text and keeps web links', () => {
    const last = doc.content!.at(-1)!;
    const texts = find(last, 'text');
    expect(texts.find((t) => t.text === 'Retro notes')!.marks).toBeUndefined();
    expect(texts.find((t) => t.text === 'the Notion guide')!.marks).toEqual([
      { type: 'link', attrs: { href: 'https://www.notion.so/help' } },
    ]);
  });

  it('matches the golden document the web schema test loads', () => {
    const golden = JSON.parse(read('weekly-plan.expected.json'));
    expect(doc).toEqual(golden);
  });
});

describe('notionMarkdownToTiptap: refusals and edge cases', () => {
  it('never keeps a javascript: link', () => {
    const { doc } = convert('[click](javascript:alert(1))');
    expect(find(doc, 'text')[0]).toEqual({ type: 'text', text: 'click' });
  });

  it('records raw HTML and missing images as skipped', () => {
    const { doc, skipped } = convert('<div>raw</div>\n\n![gone](missing.gif)');
    expect(types(doc)).toEqual(['paragraph']);
    expect(skipped).toEqual(['raw HTML block', 'image missing.gif']);
  });

  it('gives an empty page one empty paragraph', () => {
    expect(convert('# Only a title').doc).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph' }],
    });
  });

  it('lists image and link targets for the upload pass', () => {
    expect(collectLinkTargets('![a](x.png) [b](y.md)')).toEqual(['x.png', 'y.md']);
  });
});

describe('notionHtmlToMarkdown (HTML export)', () => {
  const { title, markdown } = notionHtmlToMarkdown(read(MEETING));
  const { doc } = convert(markdown);

  it('reads the title and drops the head, styles and property header', () => {
    expect(title).toBe('Meeting Notes');
    expect(markdown).not.toMatch(/print-color-adjust|page-title|@29\/11\/2026/);
  });

  it('keeps headings, lists, to-dos, the header-less table and the image', () => {
    expect(types(doc)).toEqual([
      'heading',
      'bulletList',
      'taskList',
      'table',
      'image',
      'paragraph',
    ]);
    expect(find(doc, 'listItem')).toHaveLength(2);
    expect(find(doc, 'taskItem')[0]!.attrs).toEqual({ checked: true });
    expect(find(find(doc, 'table')[0]!, 'tableHeader')).toHaveLength(2);
  });
});

describe('parseCsv', () => {
  it('handles a BOM, quotes, doubled quotes, CRLF and blank lines', () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\nlast,\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['last', ''],
    ]);
  });

  it('keeps a newline inside a quoted field', () => {
    expect(parseCsv('a\n"line 1\nline 2"')).toEqual([['a'], ['line 1\nline 2']]);
  });
});

describe('notionHtmlToMarkdown on hostile input', () => {
  it('stays linear on many unclosed tags', () => {
    const html = '<table '.repeat(200_000) + '<head '.repeat(200_000);
    const started = performance.now();
    expect(notionHtmlToMarkdown(html).markdown).toBe('');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('drops a table with no rows instead of crashing', () => {
    expect(notionHtmlToMarkdown('<p>a</p><table></table>').markdown).toBe('a');
  });

  it('does not take <thead> for <th> or <header> for <head>', () => {
    const html =
      '<header><h1>T</h1></header><p>kept</p>' +
      '<table><thead><tr><td>A</td></tr></thead><tbody><tr><td>1</td></tr></tbody></table>';
    const { markdown } = notionHtmlToMarkdown(html);
    expect(markdown).toContain('kept');
    expect(markdown).toContain('| A |');
  });
});
