// @vitest-environment jsdom
// Applying chosen blocks to a live editor document, with the real schema of the editor.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { blockEntriesOfDocument, blockEntriesOfYjs } from '../content-merge';
import { applyBlockEdits, planBlockEdits } from '../apply-blocks';

let wrapper: VueWrapper;
let schema: Schema;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  schema = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!.schema;
});
afterAll(() => wrapper.unmount());

const para = (text: string) => ({
  type: 'paragraph',
  content: text ? [{ type: 'text', text }] : undefined,
});

const docOf = (...texts: string[]) =>
  schema.nodeFromJSON({ type: 'doc', content: texts.map(para) });

function entriesOf(...texts: string[]) {
  const doc = prosemirrorJSONToYDoc(schema, { type: 'doc', content: texts.map(para) }, 'default');
  try {
    return blockEntriesOfYjs(doc, schema);
  } finally {
    doc.destroy();
  }
}

const keys = (...texts: string[]) => entriesOf(...texts).map((entry) => entry.key);
const originals = (...texts: string[]) =>
  new Map(entriesOf(...texts).map((entry) => [entry.key, entry.json]));

function texts(state: EditorState): string[] {
  const found: string[] = [];
  state.doc.forEach((node) => found.push(node.textContent));
  return found;
}

function run(live: string[], compared: string[], chosen: string[], known: string[]) {
  const state = EditorState.create({ schema, doc: docOf(...live) });
  const plan = planBlockEdits(
    state.doc,
    keys(...compared),
    keys(...chosen),
    originals(...known),
    schema
  );
  const tr = applyBlockEdits(state.tr, plan);
  return { plan, after: texts(state.apply(tr)), steps: tr.steps.length };
}

describe('planBlockEdits and applyBlockEdits', () => {
  it('inserts a block that only the device has, after the block before it', () => {
    const { after, plan } = run(['A', 'C'], ['A', 'C'], ['A', 'B', 'C'], ['A', 'B', 'C']);
    expect(after).toEqual(['A', 'B', 'C']);
    expect(plan.skipped).toBe(0);
  });

  it('replaces a block with the chosen one', () => {
    const { after } = run(
      ['A', 'old', 'C'],
      ['A', 'old', 'C'],
      ['A', 'new', 'C'],
      ['A', 'old', 'C', 'new']
    );
    expect(after).toEqual(['A', 'new', 'C']);
  });

  it('keeps the text another member typed while the screen was open', () => {
    // The page now holds a new block "Z" that was not there when the comparison was made
    const { after } = run(['A', 'old', 'Z'], ['A', 'old'], ['A', 'new'], ['A', 'old', 'new']);
    expect(after).toEqual(['A', 'new', 'Z']);
  });

  it('skips a difference whose blocks changed meanwhile, and reports it', () => {
    const { after, plan } = run(
      ['A', 'edited by someone'],
      ['A', 'old'],
      ['A', 'new'],
      ['A', 'old', 'new']
    );
    expect(after).toEqual(['A', 'edited by someone']);
    expect(plan.skipped).toBe(1);
  });

  it('does a second apply as nothing', () => {
    const first = run(['A', 'old'], ['A', 'old'], ['A', 'new'], ['A', 'old', 'new']);
    const again = run(first.after, ['A', 'old'], ['A', 'new'], ['A', 'old', 'new']);
    expect(again.after).toEqual(['A', 'new']);
  });

  it('is one transaction, so that one undo step reverts it', () => {
    const state = EditorState.create({ schema, doc: docOf('A', 'x', 'y') });
    const plan = planBlockEdits(
      state.doc,
      keys('A', 'x', 'y'),
      keys('A', 'X', 'y', 'Q'),
      originals('A', 'x', 'y', 'X', 'Q'),
      schema
    );
    const tr = applyBlockEdits(state.tr, plan);
    expect(tr.docChanged).toBe(true);
    expect(texts(state.apply(tr))).toEqual(['A', 'X', 'y', 'Q']);
  });

  it('puts a block on a blank page', () => {
    const { after } = run([''], [], ['hello'], ['hello']);
    expect(after).toEqual(['hello']);
  });

  it('never loses a block: a chosen block that no copy holds is refused', () => {
    const state = EditorState.create({ schema, doc: docOf('A') });
    expect(() =>
      planBlockEdits(state.doc, keys('A'), keys('A', 'ghost'), originals('A'), schema)
    ).toThrow(/ghost|no copy/i);
  });

  it('reads the entries of the live document the same way as those of a copy', () => {
    const state = EditorState.create({ schema, doc: docOf('A', 'B') });
    expect(blockEntriesOfDocument(state.doc).map((e) => e.key)).toEqual(keys('A', 'B'));
  });
});
