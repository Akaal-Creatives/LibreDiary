// @vitest-environment jsdom
// The merge core, with the real schema of the editor.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import {
  UnmergeableError,
  blocksOfHtml,
  blocksOfYjs,
  buildStateFromHtml,
  classifyServerCopies,
  diff3Blocks,
  twoWayChunks,
  docFromState,
  twoWayDifferences,
} from '../content-merge';

let wrapper: VueWrapper;
let schema: Schema;
let editor: InstanceType<typeof TiptapEditor>['editor'];

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  editor = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor;
  schema = editor!.schema;
});
afterAll(() => wrapper.unmount());

const para = (text: string) => ({
  type: 'paragraph',
  content: text ? [{ type: 'text', text }] : undefined,
});

function yjsOf(blocks: object[], annotations: Record<string, string> = {}): Y.Doc {
  const doc = prosemirrorJSONToYDoc(schema, { type: 'doc', content: blocks }, 'default');
  for (const [key, value] of Object.entries(annotations)) doc.getMap('annotations').set(key, value);
  return doc;
}

const htmlBlocks = (html: string) => blocksOfHtml(html, schema);

describe('the class of the two server copies', () => {
  it.each([
    ['both empty', '', [], 'BOTH_EMPTY'],
    ['an empty paragraph only', '<p></p>', [], 'BOTH_EMPTY'],
    ['saved text only', '<p>Saved</p>', [], 'ONLY_HTML'],
    ['a state only', '', [para('State')], 'ONLY_YJS'],
    ['the same text', '<p>Same</p>', [para('Same')], 'EQUAL'],
    ['different text', '<p>Saved</p>', [para('State')], 'DIFFERENT'],
    ['a block on one side only', '<p>One</p><p>Two</p>', [para('One')], 'DIFFERENT'],
  ])('%s', (_name, html, blocks, expected) => {
    const yjs = blocksOfYjs(yjsOf(blocks), schema);
    expect(classifyServerCopies(htmlBlocks(html), yjs)).toBe(expected);
  });

  it('never picks a winner, whatever the page: the flag and the date are no input', () => {
    // The signature has no date and no flag: two copies that differ are DIFFERENT
    expect(classifyServerCopies(['a'], ['b'])).toBe('DIFFERENT');
    expect(classifyServerCopies.length).toBe(2);
  });

  it('treats text that differs only in white space as equal, and keeps code spaces', () => {
    const spaced = htmlBlocks('<p>two  spaces and trailing </p>');
    const state = blocksOfYjs(yjsOf([para('two spaces and trailing')]), schema);
    expect(classifyServerCopies(spaced, state)).toBe('EQUAL');

    const code = htmlBlocks('<pre><code>a  b</code></pre>');
    const other = htmlBlocks('<pre><code>a b</code></pre>');
    expect(classifyServerCopies(code, other)).toBe('DIFFERENT');
  });

  it('treats the trailing newline of a code block, and the embedUrl of an embed, as equal', () => {
    expect(
      classifyServerCopies(
        htmlBlocks('<pre><code>const a = 1;\n</code></pre>'),
        htmlBlocks('<pre><code>const a = 1;</code></pre>')
      )
    ).toBe('EQUAL');
  });

  it('treats text that differs only in a generated id as equal, and any other text as different', () => {
    const withId = (id: string, text: string) => ({
      type: 'heading',
      attrs: { level: 2, id },
      content: [{ type: 'text', text }],
    });
    const a = blocksOfYjs(yjsOf([withId('x1', 'Title')]), schema);
    const b = blocksOfYjs(yjsOf([withId('y2', 'Title')]), schema);
    const c = blocksOfYjs(yjsOf([withId('y2', 'Other')]), schema);
    expect(classifyServerCopies(a, b)).toBe('EQUAL');
    expect(classifyServerCopies(a, c)).toBe('DIFFERENT');
  });

  it('refuses a ciphertext: a locked workspace is never classified', () => {
    const sealed = btoa(String.fromCharCode(1, ...new Array(40).fill(7)));
    expect(() => blocksOfHtml(sealed, schema)).toThrow(UnmergeableError);
  });

  it('refuses a state with an unknown root or a missing part', () => {
    const unknown = yjsOf([para('x')]);
    unknown.getMap('secret-new-feature').set('a', 1);
    expect(() => blocksOfYjs(unknown, schema)).toThrow(UnmergeableError);

    // An update that builds on an earlier one that is not here: a part is missing
    const doc = yjsOf([para('x')]);
    const known = new Y.Doc();
    Y.applyUpdate(known, Y.encodeStateAsUpdate(doc));
    doc.getXmlFragment('default').insert(1, [new Y.XmlElement('paragraph')]);
    const later = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(known));
    expect(() => docFromState(later)).toThrow(UnmergeableError);
  });
});

// One sample of each block of the editor schema that is not plain text
// [node that must survive, saved text]
const RICH_BLOCKS: [string, string][] = [
  ['callout', '<div data-callout-type="info"><p>callout</p></div>'],
  [
    'toggle',
    '<details><summary>sum</summary><div data-toggle-content><p>hidden</p></div></details>',
  ],
  [
    'footnoteContent',
    '<p>note<sup data-footnote-ref footnoteid="fn-1" label="1">1</sup></p>' +
      '<div data-footnote-content footnoteid="fn-1" label="1">' +
      '<span class="footnote-label">[1] </span><span class="footnote-text">foot</span></div>',
  ],
  ['mathBlock', '<div data-type="mathBlock" latex="a^2"></div>'],
  ['mermaidDiagram', '<div data-type="mermaidDiagram" code="graph TD; A-->B"></div>'],
  [
    'embed',
    '<div data-type="embed" url="https://youtu.be/x" embedurl="https://youtube.com/embed/x"></div>',
  ],
  ['image', '<img src="/uploads/a.png" alt="a">'],
  ['table', '<table><tbody><tr><th><p>h</p></th></tr><tr><td><p>c</p></td></tr></tbody></table>'],
];

describe('the class of the two server copies, with every block of the editor', () => {
  it.each(RICH_BLOCKS)('%s: the saved text and the state of one editor are EQUAL', (node, html) => {
    editor!.commands.setContent(html);
    const saved = htmlBlocks(editor!.getHTML());
    const state = blocksOfYjs(prosemirrorJSONToYDoc(schema, editor!.getJSON(), 'default'), schema);

    // The block is kept as itself, not turned into plain text
    expect(saved.join()).toContain(`"type":"${node}"`);
    expect(saved.join()).not.toContain('"footnoteId":null');
    expect(classifyServerCopies(saved, state)).toBe('EQUAL');
    // Parsed a second time, the saved text gives the same blocks
    expect(htmlBlocks(editor!.getHTML())).toEqual(saved);
  });

  it.each(RICH_BLOCKS)('%s: the state built from the saved text is EQUAL', (_name, html) => {
    const state = blocksOfYjs(docFromState(buildStateFromHtml(html, schema, null)), schema);
    expect(classifyServerCopies(htmlBlocks(html), state)).toBe('EQUAL');
  });

  it.each(RICH_BLOCKS)('%s: each class', (_name, html) => {
    const rich = htmlBlocks(html);
    const plain = htmlBlocks('<p>other</p>');
    expect(classifyServerCopies(rich, [])).toBe('ONLY_HTML');
    expect(classifyServerCopies([], rich)).toBe('ONLY_YJS');
    expect(classifyServerCopies(rich, rich)).toBe('EQUAL');
    expect(classifyServerCopies(rich, plain)).toBe('DIFFERENT');
  });

  it('treats embeds that differ only in the stored embedUrl as equal, and other urls as different', () => {
    // The parser derives embedUrl from url, so only a Yjs state can hold another one
    const embed = (url: string, embedUrl: string) =>
      blocksOfYjs(yjsOf([{ type: 'embed', attrs: { url, embedUrl, provider: null } }]), schema);
    const youtube = 'https://youtu.be/x';
    expect(
      classifyServerCopies(
        embed(youtube, 'https://youtube.com/embed/x'),
        embed(youtube, 'https://www.youtube-nocookie.com/embed/x')
      )
    ).toBe('EQUAL');
    expect(
      classifyServerCopies(
        embed(youtube, 'https://youtube.com/embed/x'),
        embed('https://youtu.be/y', 'https://youtube.com/embed/x')
      )
    ).toBe('DIFFERENT');
  });

  it('treats a changed math formula, diagram, image or table cell as different', () => {
    const pairs: [string, string][] = [
      [
        '<div data-type="mathBlock" latex="a^2"></div>',
        '<div data-type="mathBlock" latex="a^3"></div>',
      ],
      [
        '<div data-type="mermaidDiagram" code="graph TD; A-->B"></div>',
        '<div data-type="mermaidDiagram" code="graph TD; A-->C"></div>',
      ],
      ['<img src="/uploads/a.png" alt="a">', '<img src="/uploads/b.png" alt="a">'],
      [
        '<table><tbody><tr><td><p>c</p></td></tr></tbody></table>',
        '<table><tbody><tr><td><p>d</p></td></tr></tbody></table>',
      ],
    ];
    for (const [a, b] of pairs) {
      expect(classifyServerCopies(htmlBlocks(a), htmlBlocks(b))).toBe('DIFFERENT');
    }
  });
});

describe('the state built from saved text', () => {
  it('holds the same blocks as the saved text', () => {
    const html = '<h2>Plan</h2><p>First <strong>bold</strong></p><ul><li><p>one</p></li></ul>';
    const state = buildStateFromHtml(html, schema, null);

    const doc = docFromState(state);
    expect(blocksOfYjs(doc, schema)).toEqual(htmlBlocks(html));
  });

  it('carries every root of the old state beside the body', () => {
    const old = yjsOf([], {});
    old.getMap('annotations').set('img-1', 'drawing');
    old.getMap('canvas-elements').set('e1', 'box');
    old.getMap('pdfHighlights').set('h1', 'mark');
    old.getArray('pdfMarginNotes').push(['note']);

    const state = buildStateFromHtml('<p>Saved</p>', schema, Y.encodeStateAsUpdate(old));

    const doc = docFromState(state);
    expect(doc.getMap('annotations').get('img-1')).toBe('drawing');
    expect(doc.getMap('canvas-elements').get('e1')).toBe('box');
    expect(doc.getMap('pdfHighlights').get('h1')).toBe('mark');
    expect(doc.getArray('pdfMarginNotes').toArray()).toEqual(['note']);
    expect(blocksOfYjs(doc, schema)).toEqual(htmlBlocks('<p>Saved</p>'));
  });

  it('replaces the empty paragraph that the editor keeps in a page with no text', () => {
    const old = yjsOf([para('')]);
    old.getMap('annotations').set('img-1', 'drawing');

    const state = buildStateFromHtml('<p>Saved</p>', schema, Y.encodeStateAsUpdate(old));

    const doc = docFromState(state);
    expect(blocksOfYjs(doc, schema)).toEqual(htmlBlocks('<p>Saved</p>'));
    expect(doc.getXmlFragment('default').length).toBe(1);
    expect(doc.getMap('annotations').get('img-1')).toBe('drawing');
  });

  it('makes the same bytes twice, so that two browsers make the same items', () => {
    const a = buildStateFromHtml('<p>Saved</p>', schema, null);
    const b = buildStateFromHtml('<p>Saved</p>', schema, null);
    expect(Buffer.from(a)).toEqual(Buffer.from(b));
  });

  it('refuses an old state that has a body, or an unknown root', () => {
    expect(() =>
      buildStateFromHtml('<p>Saved</p>', schema, Y.encodeStateAsUpdate(yjsOf([para('frozen')])))
    ).toThrow(UnmergeableError);
    const unknown = new Y.Doc();
    unknown.getMap('new-thing').set('a', 1);
    expect(() =>
      buildStateFromHtml('<p>Saved</p>', schema, Y.encodeStateAsUpdate(unknown))
    ).toThrow(UnmergeableError);
  });
});

describe('the three-way merge', () => {
  const s = (text: string) => text.split('');
  const run = (base: string, mine: string, other: string) => {
    const result = diff3Blocks(s(base), s(mine), s(other));
    return result.kind === 'merged'
      ? result.blocks.join('')
      : result.differences
          .map((d) => `${d.base.join('')}|${d.mine.join('')}|${d.other.join('')}`)
          .join(';');
  };

  it.each([
    ['no change', 'abc', 'abc', 'abc', 'abc'],
    ['one side changed', 'abc', 'aXc', 'abc', 'aXc'],
    ['both changed different blocks', 'abcde', 'aXcde', 'abcYe', 'aXcYe'],
    ['both changed the same block', 'abc', 'aXc', 'aYc', 'b|X|Y'],
    ['both made the same change', 'abc', 'aXc', 'aXc', 'aXc'],
    ['delete against edit', 'abc', 'ac', 'aYc', 'b||Y'],
    ['adjacent blocks', 'abcd', 'aXcd', 'abYd', 'bc|Xc|bY'],
    ['move on one side', 'abcd', 'acdb', 'abcd', 'acdb'],
    ['move against edit of the moved block', 'abcd', 'acdb', 'aXcd', 'b||X'],
    ['both append', 'a', 'ab', 'ac', '|b|c'],
  ])('%s', (_name, base, mine, other, want) => {
    expect(run(base, mine, other)).toBe(want);
  });

  it('never returns a merged list while a difference is open', () => {
    const result = diff3Blocks(['a'], ['b'], ['c']);
    expect(result.kind).toBe('differences');
    expect(result).not.toHaveProperty('blocks');
  });

  it('loses no block of any input in 2,000 random cases', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const list = () => Array.from({ length: random(8) }, () => 'abcdef'[random(6)]!);
    for (let round = 0; round < 2000; round++) {
      const [base, mine, other] = [list(), list(), list()];
      const result = diff3Blocks(base, mine, other);
      const seen =
        result.kind === 'merged'
          ? result.blocks
          : result.chunks.flatMap((c) => (c.kind === 'clean' ? c.blocks : [...c.mine, ...c.other]));
      // A block that a side added is in the merge, or in a difference
      for (const block of [...mine, ...other]) {
        if (!base.includes(block)) expect(seen).toContain(block);
      }
      // Without a difference, a block that both sides kept is in the merge
      if (result.kind === 'merged') {
        for (const block of mine.filter((item) => other.includes(item))) {
          expect(result.blocks).toContain(block);
        }
      }
    }
  });

  it('lists where two copies differ, for the compare screen', () => {
    expect(twoWayDifferences(s('abc'), s('abc'))).toEqual([]);
    expect(twoWayDifferences(s('abcd'), s('aXcd'))).toEqual([{ a: ['b'], b: ['X'] }]);
    expect(twoWayDifferences(s('ab'), s('abc'))).toEqual([{ a: [], b: ['c'] }]);
  });
});

describe('block comparison (Myers)', () => {
  function lcsLength(a: readonly string[], b: readonly string[]): number {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      let diagonal = 0;
      for (let j = 1; j <= b.length; j++) {
        const above = row[j]!;
        row[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : Math.max(row[j]!, row[j - 1]!);
        diagonal = above;
      }
    }
    return row[b.length]!;
  }
  function seeded(seed: number) {
    let state = seed;
    return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  }

  it('pairs as many blocks as a longest common subsequence, in order', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = seeded(seed);
      const list = () =>
        Array.from({ length: Math.floor(next() * 25) }, () => 'abcde'[Math.floor(next() * 5)]!);
      const a = list();
      const b = list();
      const chunks = twoWayChunks(a, b);
      const same = chunks.flatMap((chunk) => (chunk.kind === 'same' ? chunk.items : []));
      expect(same.length, `seed ${seed}`).toBe(lcsLength(a, b));
      expect(
        chunks.flatMap((c) => (c.kind === 'same' ? c.items : c.a)),
        `seed ${seed}`
      ).toEqual(a);
      expect(
        chunks.flatMap((c) => (c.kind === 'same' ? c.items : c.b)),
        `seed ${seed}`
      ).toEqual(b);
    }
  });

  it('gives one coarse difference, not a wrong merge, when the lists differ too much', () => {
    const base = Array.from({ length: 3000 }, (_, i) => `b${i}`);
    const mine = ['start', ...base.map((block) => `${block}-mine`), 'end'];
    const other = ['start', ...base.map((block) => `${block}-other`), 'end'];
    const result = diff3Blocks(base, mine, other);
    expect(result.kind).toBe('differences');
    if (result.kind !== 'differences') throw new Error('expected differences');
    expect(result.differences).toHaveLength(1);
    expect(result.differences[0]!.mine).toEqual(mine);
  });

  it('still merges a small edit at each end of a long page', () => {
    const base = Array.from({ length: 10_000 }, (_, i) => `b${i}`);
    const mine = ['new-start', ...base.slice(1)];
    const other = [...base.slice(0, -1), 'new-end'];
    const result = diff3Blocks(base, mine, other);
    expect(result).toEqual({
      kind: 'merged',
      blocks: ['new-start', ...base.slice(1, -1), 'new-end'],
    });
  });
});
