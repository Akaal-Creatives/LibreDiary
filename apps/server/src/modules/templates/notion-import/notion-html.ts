/**
 * Prepare a Notion HTML export page for the Markdown path.
 *
 * Notion HTML pages carry a <head> with styles, a <header> with the title and
 * property table, then the body. Only the body is content.
 *
 * The input is untrusted and can be large, so every step here is a linear
 * indexOf scan. No backtracking regular expressions run over the page.
 */
import { htmlToMarkdown } from '../../markdown/markdown.service.js';

function decode(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

/**
 * Call `edit` on each `<tag …>…</tag>` section, in order. Tag names are matched
 * case-sensitively: Notion writes lower case. An unclosed section runs to the end.
 */
function eachSection(html: string, tag: string, edit: (section: string) => string): string {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let out = '';
  let from = 0;
  for (;;) {
    const start = html.indexOf(open, from);
    if (start < 0) break;
    const next = html[start + open.length];
    if (next !== '>' && next !== ' ' && next !== '/') {
      // `<th` must not match `<thead`.
      out += html.slice(from, start + open.length);
      from = start + open.length;
      continue;
    }
    const endAt = html.indexOf(close, start);
    const end = endAt < 0 ? html.length : endAt + close.length;
    out += html.slice(from, start) + edit(html.slice(start, end));
    from = end;
  }
  return out + html.slice(from);
}

const drop = () => '';

/**
 * GFM tables need a heading row. Notion writes tables without one as a plain
 * <tbody>, which turndown would keep as raw HTML. Promote the first row.
 */
function promoteFirstRow(table: string): string {
  // turndown-plugin-gfm throws on a table with no rows: drop it.
  if (!table.includes('<tr')) return '';
  if (table.includes('<th ') || table.includes('<th>')) return table;
  let done = false;
  return eachSection(table, 'tr', (row) => {
    if (done) return row;
    done = true;
    return row.replaceAll('<td', '<th').replaceAll('</td>', '</th>');
  });
}

/** Notion draws to-do boxes as styled divs. Turn them into checkboxes the GFM rules know. */
function toDoCheckboxes(html: string): string {
  return html
    .replaceAll('<div class="checkbox checkbox-on"></div>', '<input type="checkbox" checked>')
    .replaceAll('<div class="checkbox checkbox-off"></div>', '<input type="checkbox">');
}

function readTitle(html: string): string | null {
  const start = html.indexOf('<title>');
  if (start < 0) return null;
  const end = html.indexOf('</title>', start);
  if (end < 0) return null;
  return decode(html.slice(start + '<title>'.length, end)).trim() || null;
}

export function notionHtmlToMarkdown(html: string): { title: string | null; markdown: string } {
  let body = toDoCheckboxes(html);
  for (const tag of ['head', 'style', 'script', 'header']) body = eachSection(body, tag, drop);
  body = eachSection(body, 'table', promoteFirstRow);
  return { title: readTitle(html), markdown: htmlToMarkdown(body) };
}
