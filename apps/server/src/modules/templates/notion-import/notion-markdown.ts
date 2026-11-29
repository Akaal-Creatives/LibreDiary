/**
 * Convert one Notion-exported Markdown page into Tiptap JSON for the LibreDiary editor.
 *
 * Scope: the node set a Notion export produces (headings, paragraphs, lists,
 * task lists, quotes, code, rules, tables, images). It maps marked tokens
 * straight to the editor's node names. It is not a general HTML or editor
 * round-trip converter: LibreDiary-only nodes (callout, toggle, maths, …) never
 * appear in a Notion export, so nothing here can drop them.
 */
import { marked, type Token, type Tokens } from 'marked';
import type { TiptapMark, TiptapNode } from '../../../utils/tiptap-to-yjs.js';

/** What a relative link or image inside the export points at, after lookup. */
export type AssetRef =
  | { kind: 'image'; src: string }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'page' }
  | { kind: 'missing' };

export interface ConvertContext {
  /** Resolve a link or image target (still URL-encoded, as written in the file). */
  resolve: (href: string) => AssetRef;
  /** Record content the converter could not keep. */
  skip: (what: string) => void;
}

const SAFE_LINK = /^(https?:|mailto:)/i;

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function textNode(text: string, marks: TiptapMark[]): TiptapNode {
  return marks.length > 0 ? { type: 'text', text, marks: [...marks] } : { type: 'text', text };
}

/** A soft line break inside a paragraph becomes a hard break, as Notion shows it. */
function textNodes(text: string, marks: TiptapMark[]): TiptapNode[] {
  const out: TiptapNode[] = [];
  text.split('\n').forEach((line, i) => {
    if (i > 0) out.push({ type: 'hardBreak' });
    if (line) out.push(textNode(line, marks));
  });
  return out;
}

/**
 * Inline content. Images are block nodes in the editor, so they come back
 * separately and the caller splits the paragraph around them.
 */
type Inline = TiptapNode | { image: TiptapNode };

type InlineHandler = (token: Token, marks: TiptapMark[], ctx: ConvertContext) => Inline[];

/** Emphasis-style tokens: convert the children with one more mark. */
const withMark =
  (type: string): InlineHandler =>
  (token, marks, ctx) =>
    convertInline(
      (token as Tokens.Strong | Tokens.Em | Tokens.Del).tokens,
      [...marks, { type }],
      ctx
    );

const INLINE_HANDLERS = new Map<string, InlineHandler>([
  [
    'text',
    (token, marks, ctx) => {
      const t = token as Tokens.Text;
      if (t.tokens && t.tokens.length > 0) return convertInline(t.tokens, marks, ctx);
      return t.text ? textNodes(decodeEntities(t.text), marks) : [];
    },
  ],
  ['escape', (token, marks) => [textNode(decodeEntities((token as Tokens.Escape).text), marks)]],
  ['strong', withMark('bold')],
  ['em', withMark('italic')],
  ['del', withMark('strike')],
  [
    'codespan',
    (token, marks) => [
      textNode(decodeEntities((token as Tokens.Codespan).text), [...marks, { type: 'code' }]),
    ],
  ],
  ['br', () => [{ type: 'hardBreak' }]],
  ['image', (token, _marks, ctx) => imageInline(token as Tokens.Image, ctx)],
  ['link', (token, marks, ctx) => linkInline(token as Tokens.Link, marks, ctx)],
  // Inline HTML such as <aside> or <br>: keep the visible text only.
  [
    'html',
    (token) =>
      (token as Tokens.HTML).text.trim().toLowerCase().startsWith('<br')
        ? [{ type: 'hardBreak' }]
        : [],
  ],
]);

function convertInline(tokens: Token[], marks: TiptapMark[], ctx: ConvertContext): Inline[] {
  const out: Inline[] = [];
  for (const token of tokens) {
    const handler = INLINE_HANDLERS.get(token.type);
    if (handler) out.push(...handler(token, marks, ctx));
    else ctx.skip(`inline ${token.type}`);
  }
  return out;
}

function imageInline(token: Tokens.Image, ctx: ConvertContext): Inline[] {
  const alt = token.text || null;
  if (SAFE_LINK.test(token.href) && !token.href.toLowerCase().startsWith('mailto:')) {
    return [{ image: { type: 'image', attrs: { src: token.href, alt } } }];
  }
  const ref = ctx.resolve(token.href);
  if (ref.kind === 'image') return [{ image: { type: 'image', attrs: { src: ref.src, alt } } }];
  ctx.skip(`image ${token.href}`);
  return [];
}

function linkInline(token: Tokens.Link, marks: TiptapMark[], ctx: ConvertContext): Inline[] {
  // Notion HTML wraps each image in a link to itself: keep the image.
  if (SAFE_LINK.test(token.href)) {
    return convertInline(
      token.tokens,
      [...marks, { type: 'link', attrs: { href: token.href } }],
      ctx
    );
  }
  // Links to other pages, files or databases inside the export: the text stays, the link goes.
  return convertInline(token.tokens, marks, ctx);
}

function paragraphNodes(inline: Inline[]): TiptapNode[] {
  const blocks: TiptapNode[] = [];
  let run: TiptapNode[] = [];
  const flush = () => {
    if (run.length > 0) blocks.push({ type: 'paragraph', content: run });
    run = [];
  };
  for (const item of inline) {
    if ('image' in item) {
      flush();
      blocks.push(item.image);
    } else {
      run.push(item);
    }
  }
  flush();
  return blocks;
}

function tableNode(header: string[], rows: string[][]): TiptapNode {
  const width = Math.max(header.length, ...rows.map((r) => r.length));
  const cell = (type: 'tableHeader' | 'tableCell', text: string): TiptapNode => ({
    type,
    content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }],
  });
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? '');
  return {
    type: 'table',
    content: [
      { type: 'tableRow', content: pad(header).map((t) => cell('tableHeader', t)) },
      ...rows.map((r) => ({ type: 'tableRow', content: pad(r).map((t) => cell('tableCell', t)) })),
    ],
  };
}

function markdownTable(token: Tokens.Table, ctx: ConvertContext): TiptapNode {
  const cell = (type: 'tableHeader' | 'tableCell', c: Tokens.TableCell): TiptapNode => {
    const inline = convertInline(c.tokens, [], ctx);
    const content = inline.filter((n): n is TiptapNode => !('image' in n));
    if (content.length < inline.length) ctx.skip('image inside a table cell');
    return { type, content: [{ type: 'paragraph', content }] };
  };
  return {
    type: 'table',
    content: [
      { type: 'tableRow', content: token.header.map((c) => cell('tableHeader', c)) },
      ...token.rows.map((r) => ({ type: 'tableRow', content: r.map((c) => cell('tableCell', c)) })),
    ],
  };
}

/** A paragraph that is only a link to a CSV in the export becomes that table. */
function csvTableFor(token: Tokens.Paragraph, ctx: ConvertContext): TiptapNode | null {
  const only = token.tokens.filter((t) => !(t.type === 'text' && !(t as Tokens.Text).text.trim()));
  if (only.length !== 1 || only[0]!.type !== 'link') return null;
  const link = only[0] as Tokens.Link;
  if (!/\.csv$/i.test(link.href.split('#')[0]!)) return null;
  const ref = ctx.resolve(link.href);
  if (ref.kind !== 'table' || ref.rows.length === 0) return null;
  const [header, ...rows] = ref.rows;
  return tableNode(header!, rows);
}

function listItemContent(item: Tokens.ListItem, ctx: ConvertContext): TiptapNode[] {
  const blocks = convertBlocks(
    item.tokens.filter((t) => t.type !== 'checkbox'),
    ctx
  );
  // The editor requires a list item to start with a paragraph.
  if (blocks[0]?.type !== 'paragraph') blocks.unshift({ type: 'paragraph' });
  return blocks;
}

/**
 * A list can mix to-do items and plain items (Notion writes them as separate
 * lists that Markdown joins). Split it into runs so each item keeps its kind.
 */
function listNodes(token: Tokens.List, ctx: ConvertContext): TiptapNode[] {
  const runs: Tokens.ListItem[][] = [];
  for (const item of token.items) {
    const last = runs[runs.length - 1];
    if (last && last[0]!.task === item.task) last.push(item);
    else runs.push([item]);
  }
  const start = typeof token.start === 'number' ? token.start : 1;
  return runs.map((items, i) => {
    if (items[0]!.task) {
      return {
        type: 'taskList',
        content: items.map((item) => ({
          type: 'taskItem',
          attrs: { checked: item.checked === true },
          content: listItemContent(item, ctx),
        })),
      };
    }
    const runStart = start + runs.slice(0, i).reduce((n, r) => n + r.length, 0);
    return {
      type: token.ordered ? 'orderedList' : 'bulletList',
      ...(token.ordered && runStart !== 1 ? { attrs: { start: runStart } } : {}),
      content: items.map((item) => ({ type: 'listItem', content: listItemContent(item, ctx) })),
    };
  });
}

type BlockHandler = (token: Token, ctx: ConvertContext) => TiptapNode[];

const BLOCK_HANDLERS = new Map<string, BlockHandler>([
  ['space', () => []],
  [
    'heading',
    (token, ctx) => {
      const t = token as Tokens.Heading;
      const inline = convertInline(t.tokens, [], ctx).filter(
        (n): n is TiptapNode => !('image' in n)
      );
      return [{ type: 'heading', attrs: { level: t.depth }, content: inline }];
    },
  ],
  [
    'paragraph',
    (token, ctx) => {
      const t = token as Tokens.Paragraph;
      const table = csvTableFor(t, ctx);
      return table ? [table] : paragraphNodes(convertInline(t.tokens, [], ctx));
    },
  ],
  [
    // Block-level text appears inside tight list items.
    'text',
    (token, ctx) => {
      const t = token as Tokens.Text;
      return paragraphNodes(t.tokens ? convertInline(t.tokens, [], ctx) : textNodes(t.text, []));
    },
  ],
  ['list', (token, ctx) => listNodes(token as Tokens.List, ctx)],
  [
    'blockquote',
    (token, ctx) => {
      const content = convertBlocks((token as Tokens.Blockquote).tokens, ctx);
      return [{ type: 'blockquote', content: content.length ? content : [{ type: 'paragraph' }] }];
    },
  ],
  [
    'code',
    (token) => {
      const t = token as Tokens.Code;
      return [
        {
          type: 'codeBlock',
          attrs: { language: t.lang?.trim().split(/\s+/)[0] || null },
          content: t.text ? [{ type: 'text', text: t.text }] : [],
        },
      ];
    },
  ],
  ['hr', () => [{ type: 'horizontalRule' }]],
  ['table', (token, ctx) => [markdownTable(token as Tokens.Table, ctx)]],
  [
    'html',
    (_token, ctx) => {
      ctx.skip('raw HTML block');
      return [];
    },
  ],
]);

function convertBlocks(tokens: Token[], ctx: ConvertContext): TiptapNode[] {
  const out: TiptapNode[] = [];
  for (const token of tokens) {
    const handler = BLOCK_HANDLERS.get(token.type);
    if (handler) out.push(...handler(token, ctx));
    else ctx.skip(`block ${token.type}`);
  }
  return out;
}

/** Image and link targets in a page, so the caller can upload images before converting. */
export function collectLinkTargets(markdown: string): string[] {
  const targets: string[] = [];
  marked.walkTokens(marked.lexer(markdown, { gfm: true }), (token) => {
    if (token.type === 'image' || token.type === 'link') {
      targets.push((token as Tokens.Image | Tokens.Link).href);
    }
  });
  return targets;
}

export interface ConvertedPage {
  title: string | null;
  doc: TiptapNode;
}

/**
 * Convert a page. A leading level-1 heading is the Notion page title: it is
 * returned as `title` and left out of the body, because the page created from
 * the template shows its title separately.
 */
export function notionMarkdownToTiptap(markdown: string, ctx: ConvertContext): ConvertedPage {
  const tokens = marked.lexer(markdown, { gfm: true });
  let title: string | null = null;
  const first = tokens.findIndex((t) => t.type !== 'space');
  if (
    first >= 0 &&
    tokens[first]!.type === 'heading' &&
    (tokens[first] as Tokens.Heading).depth === 1
  ) {
    title = decodeEntities((tokens[first] as Tokens.Heading).text).trim() || null;
    tokens.splice(first, 1);
  }
  const content = convertBlocks(tokens, ctx);
  return {
    title,
    doc: { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] },
  };
}
