// @vitest-environment jsdom
// The check of the offline edits of a device, with real Yjs documents and the real schema.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { blockEntriesOfYjs, diff3Blocks } from '../content-merge';
import { body, copyOf, edit, pageOf, paragraph, trio } from '@/test/yjs-pages';
import { applyDoubled, checkOfflineEdits, containsState, mergeMaps } from '../offline-merge';

let wrapper: VueWrapper;
let schema: Schema;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  schema = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!.schema;
});
afterAll(() => wrapper.unmount());

const texts = (doc: Y.Doc) => blockEntriesOfYjs(doc, schema).map((entry) => JSON.parse(entry.json));
const wordsOf = (doc: Y.Doc) =>
  texts(doc).map((block: { content?: { text: string }[] }) => block.content?.[0]?.text ?? '');

const check = (input: { device: Y.Doc; server: Y.Doc; base: Y.Doc | null }) =>
  checkOfflineEdits({ ...input, schema });

describe('what one side holds of the other', () => {
  it('knows a copy that holds every change of another, and one that does not', () => {
    const { base, device } = trio(['a', 'b']);
    expect(containsState(device, base)).toBe(true);
    edit(device, 0, 'a!');
    expect(containsState(device, base)).toBe(true);
    expect(containsState(base, device)).toBe(false);
  });

  it('sees a deletion that the other copy lacks', () => {
    const { base, device } = trio(['a', 'b']);
    body(device).delete(1, 1);
    // The device holds no new item, but it deleted one: the base lacks that deletion
    expect(containsState(base, device)).toBe(false);
    expect(containsState(device, base)).toBe(true);
  });
});

describe('the simple cases need no question', () => {
  it('receives when the device did not change and the server did', () => {
    const { base, device, server } = trio(['a', 'b']);
    edit(server, 1, 'b by others');
    expect(check({ device, server, base }).kind).toBe('receive');
  });

  it('receives when the server holds the offline edit already', () => {
    const { base, device, server } = trio(['a', 'b']);
    edit(device, 0, 'a offline');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(device));
    edit(server, 1, 'b by others');
    expect(check({ device, server, base }).kind).toBe('receive');
  });

  it('sends when the server did not change', () => {
    const { base, device, server } = trio(['a', 'b']);
    edit(device, 0, 'a offline');
    expect(check({ device, server, base }).kind).toBe('send');
  });

  it('sends a deletion that the server never had', () => {
    const { base, device, server } = trio(['a', 'b']);
    body(device).delete(0, 1);
    expect(check({ device, server, base }).kind).toBe('send');
  });
});

describe('both sides changed', () => {
  it('merges changes in different blocks with no question, as diff3 does', () => {
    const { base, device, server } = trio(['one', 'two', 'three', 'four']);
    edit(device, 0, 'one offline');
    edit(server, 3, 'four by others');
    const result = check({ device, server, base });
    expect(result.kind).toBe('merged');
    if (result.kind !== 'merged') return;
    const expected = diff3Blocks(
      blockEntriesOfYjs(base, schema),
      blockEntriesOfYjs(device, schema),
      blockEntriesOfYjs(server, schema),
      (entry) => entry.key
    );
    expect(expected.kind).toBe('merged');
    if (expected.kind !== 'merged') return;
    expect(result.blocks.map((entry) => entry.key)).toEqual(
      expected.blocks.map((entry) => entry.key)
    );
  });

  it('merges changes in two blocks next to each other', () => {
    const { base, device, server } = trio(['one', 'two', 'three']);
    edit(device, 0, 'one offline');
    edit(server, 1, 'two by others');
    const result = check({ device, server, base });
    expect(result.kind).toBe('merged');
    if (result.kind !== 'merged') return;
    expect(result.blocks.map((entry) => JSON.parse(entry.json).content[0].text)).toEqual([
      'one offline',
      'two by others',
      'three',
    ]);
  });

  it('asks when one block changed on both sides, and shows that difference only', () => {
    const { base, device, server } = trio(['one', 'two', 'three']);
    edit(device, 1, 'two offline');
    edit(device, 2, 'three offline');
    edit(server, 1, 'two by others');
    const result = check({ device, server, base });
    expect(result.kind).toBe('differences');
    if (result.kind !== 'differences') return;
    const open = result.chunks.filter((chunk) => chunk.kind === 'difference');
    expect(open).toHaveLength(1);
    const [only] = open;
    if (only?.kind !== 'difference') return;
    expect(only.mine.map((entry) => entry.key)).toHaveLength(1);
    expect(JSON.parse(only.mine[0]!.json).content[0].text).toBe('two offline');
    expect(JSON.parse(only.other[0]!.json).content[0].text).toBe('two by others');
    // The clean offline change is in both views
    const words = (list: typeof result.mine) =>
      list.map((entry) => JSON.parse(entry.json).content[0].text);
    expect(words(result.mine)).toEqual(['one', 'two offline', 'three offline']);
    expect(words(result.others)).toEqual(['one', 'two by others', 'three offline']);
  });

  it('counts a block deleted on one side and edited on the other as a difference', () => {
    const { base, device, server } = trio(['one', 'two', 'three']);
    body(device).delete(1, 1);
    edit(server, 1, 'two by others');
    expect(check({ device, server, base }).kind).toBe('differences');
  });

  it('asks about every block that differs when there is no base, and picks no side', () => {
    const { device, server } = trio(['one', 'two', 'three']);
    edit(device, 0, 'one offline');
    edit(server, 2, 'three by others');
    const result = check({ device, server, base: null });
    expect(result.kind).toBe('differences');
    if (result.kind !== 'differences') return;
    expect(result.basis).toBe('none');
    expect(result.chunks.filter((chunk) => chunk.kind === 'difference').length).toBeGreaterThan(0);
  });

  it('does not use a base that is not part of both copies', () => {
    const { device, server } = trio(['one', 'two']);
    edit(device, 0, 'one offline');
    edit(server, 1, 'two by others');
    // This "base" says the device never changed: with it, the offline edit would be dropped
    const stranger = pageOf(['one offline', 'two']);
    const result = check({ device, server, base: stranger });
    expect(result.kind).toBe('differences');
    if (result.kind !== 'differences') return;
    expect(result.basis).toBe('none');
  });

  it('does not use a base that the device holds but the server never had', () => {
    const start = trio(['one', 'two', 'three']);
    // The base was kept after a change that never reached the server
    edit(start.device, 0, 'one never sent');
    const base = copyOf(start.device);
    const device = copyOf(base);
    edit(device, 1, 'two offline');
    const server = start.server;
    edit(server, 2, 'three by others');
    // With that base, the server would seem to undo the first block, and the change would be lost
    const result = check({ device, server, base });
    expect(result.kind).toBe('differences');
    if (result.kind !== 'differences') return;
    expect(result.basis).toBe('none');
    expect(result.mine.map((entry) => JSON.parse(entry.json).content[0].text)).toContain(
      'one never sent'
    );
  });

  it('asks when both sides typed the same block, because Yjs would write it twice', () => {
    const { device, server } = trio(['one', 'two']);
    edit(device, 0, 'same');
    edit(server, 0, 'same');
    const merged = copyOf(server);
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(device));
    expect(wordsOf(merged)[0]).toBe('samesame');
    expect(check({ device, server, base: null }).kind).toBe('differences');
  });

  it('answers unreadable, and sends nothing, for a state that holds an unknown part', () => {
    const { base, device, server } = trio(['one']);
    edit(device, 0, 'offline');
    server.getMap('mystery').set('a', 1);
    expect(check({ device, server, base }).kind).toBe('unreadable');
  });
});

describe('the canvas and the annotations (D-25)', () => {
  const note = (text: string) => JSON.stringify({ id: 'n1', text });

  it('keeps both values of a key that both sides changed, once', () => {
    const { base, device, server } = trio(['one']);
    base.getMap('annotations').set('img|n1', note('start'));
    const baseCopy = copyOf(base);
    const deviceCopy = copyOf(baseCopy);
    const serverCopy = copyOf(baseCopy);
    deviceCopy.getMap('annotations').set('img|n1', note('device'));
    serverCopy.getMap('annotations').set('img|n1', note('server'));
    edit(deviceCopy, 0, 'one offline');
    const result = check({ device: deviceCopy, server: serverCopy, base: baseCopy });
    expect(result.kind).toBe('merged');
    if (result.kind !== 'merged') return;
    expect(result.doubled).toHaveLength(1);

    // The live document after Yjs merged the two
    const live = copyOf(serverCopy);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(deviceCopy));
    expect(applyDoubled(live, result.doubled)).toBe(1);
    const values = [...live.getMap<string>('annotations').values()].map(
      (value) => (JSON.parse(value) as { text: string }).text
    );
    expect(values.sort()).toEqual(['device', 'server']);
    expect(applyDoubled(live, result.doubled)).toBe(0);
    expect(device).toBeDefined();
    expect(server).toBeDefined();
  });

  it('adds nothing for a key that only one side changed', () => {
    const { base, device, server } = trio(['one']);
    base.getMap('annotations').set('img|n1', note('start'));
    const baseCopy = copyOf(base);
    const deviceCopy = copyOf(baseCopy);
    const serverCopy = copyOf(baseCopy);
    deviceCopy.getMap('annotations').set('img|n1', note('device'));
    edit(serverCopy, 0, 'one by others');
    const result = check({ device: deviceCopy, server: serverCopy, base: baseCopy });
    expect(result.kind).toBe('merged');
    if (result.kind !== 'merged') return;
    expect(result.doubled).toEqual([]);
    expect(device).toBeDefined();
    expect(server).toBeDefined();
  });
});

describe('the canvas and the annotations of a device, put into the live page', () => {
  const put = (doc: Y.Doc, key: string, value: unknown) =>
    doc.getMap('canvas-elements').set(key, value);
  const stored = (doc: Y.Doc) => Object.fromEntries(doc.getMap('canvas-elements').entries());

  function trioWithBase() {
    const base = new Y.Doc();
    put(base, 'a', { x: 1, y: 1 });
    put(base, 'b', { x: 2, y: 2 });
    return { base, device: copyOf(base), live: copyOf(base) };
  }

  it('adds what only the device holds, and changes what only the device changed', () => {
    const { base, device, live } = trioWithBase();
    put(device, 'c', { x: 3, y: 3 });
    put(device, 'a', { x: 9, y: 9 });
    expect(mergeMaps(live, device, base)).toEqual({ changed: 2, doubled: 0 });
    expect(stored(live)).toEqual({ a: { x: 9, y: 9 }, b: { x: 2, y: 2 }, c: { x: 3, y: 3 } });
  });

  it('keeps both forms of an entry that both sides changed, and a second run adds nothing', () => {
    const { base, device, live } = trioWithBase();
    put(device, 'a', { x: 9, y: 9 });
    put(live, 'a', { x: 5, y: 5 });
    expect(mergeMaps(live, device, base)).toEqual({ changed: 0, doubled: 1 });
    expect(stored(live).a).toEqual({ x: 5, y: 5 });
    expect(Object.keys(stored(live))).toHaveLength(3);
    expect(mergeMaps(live, device, base)).toEqual({ changed: 0, doubled: 0 });
  });

  it('removes an entry that the device deleted only when the base proves it is the same', () => {
    const { base, device, live } = trioWithBase();
    device.getMap('canvas-elements').delete('a');
    device.getMap('canvas-elements').delete('b');
    put(live, 'b', { x: 7, y: 7 });
    mergeMaps(live, device, base);
    expect(Object.keys(stored(live))).toEqual(['b']);
  });

  it('never removes an entry when there is no base', () => {
    const { base, device, live } = trioWithBase();
    device.getMap('canvas-elements').delete('a');
    mergeMaps(live, device, null);
    expect(Object.keys(stored(live)).sort()).toEqual(['a', 'b']);
    expect(base).toBeDefined();
  });
});

/** A small deterministic random source, so that a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** The device after the provider attached: Yjs merged the server into it. */
function yjsMerge(device: Y.Doc, server: Y.Doc): Y.Doc {
  const merged = copyOf(device);
  Y.applyUpdate(merged, Y.encodeStateAsUpdate(server));
  return merged;
}

describe('property: changes in different blocks never ask and never lose a block', () => {
  it('in-place edits of different blocks, whatever their places', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const next = random(seed);
      const size = 2 + Math.floor(next() * 7);
      const start = Array.from({ length: size }, (_, index) => `block ${index}`);
      const { base, device, server } = trio(start);
      const expected = [...start];
      for (let index = 0; index < size; index++) {
        const roll = next();
        if (roll < 0.3) {
          edit(device, index, `block ${index} offline`);
          expected[index] = `block ${index} offline`;
        } else if (roll < 0.6) {
          edit(server, index, `block ${index} by others`);
          expected[index] = `block ${index} by others`;
        }
      }
      const result = check({ device, server, base });
      if (result.kind === 'receive' || result.kind === 'send') continue;
      expect(result.kind, `seed ${seed}`).toBe('merged');
      if (result.kind !== 'merged') continue;
      expect(
        result.blocks.map((entry) => JSON.parse(entry.json).content?.[0]?.text),
        `seed ${seed}`
      ).toEqual(expected);
      // The merge that Yjs makes once the provider attaches gives the same blocks
      expect(wordsOf(yjsMerge(device, server)), `seed ${seed}`).toEqual(expected);
    }
  });

  it('a block added or deleted on one side, edits on the other, away from it', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const next = random(seed * 7);
      const start = Array.from({ length: 8 }, (_, index) => `block ${index}`);
      const { base, device, server } = trio(start);
      // The device works in the first three blocks, the server in the last three
      const expected = [...start];
      if (next() < 0.5) {
        body(device).delete(1, 1);
        expected.splice(1, 1);
      } else {
        body(device).insert(1, [paragraph('added offline')]);
        expected.splice(1, 0, 'added offline');
      }
      const where = expected.length - 1 - Math.floor(next() * 3);
      const text = `${expected[where]} by others`;
      const serverIndex = where - (expected.length - start.length);
      edit(server, serverIndex, text);
      expected[where] = text;
      const result = check({ device, server, base });
      expect(result.kind, `seed ${seed}`).toBe('merged');
      if (result.kind !== 'merged') continue;
      expect(
        result.blocks.map((entry) => JSON.parse(entry.json).content[0].text),
        `seed ${seed}`
      ).toEqual(expected);
      expect(wordsOf(yjsMerge(device, server)), `seed ${seed}`).toEqual(expected);
    }
  });
});

describe('the documents are only read', () => {
  it('leaves the device and the server as they were', () => {
    const { base, device, server } = trio(['one', 'two']);
    edit(device, 0, 'one offline');
    edit(server, 0, 'one by others');
    const before = [Y.encodeStateAsUpdate(device), Y.encodeStateAsUpdate(server)];
    check({ device, server, base });
    expect(Y.encodeStateAsUpdate(device)).toEqual(before[0]);
    expect(Y.encodeStateAsUpdate(server)).toEqual(before[1]);
    expect(wordsOf(device)).toEqual(['one offline', 'two']);
  });
});

describe('a block that the other side changed and changed back', () => {
  it('asks when the other side retyped the old text, and never mixes the two', () => {
    const { base, device, server } = trio(['one', 'two', 'three']);
    edit(device, 1, 'two offline');
    edit(server, 1, 'two by others');
    edit(server, 1, 'two');
    const result = check({ device, server, base });
    expect(result.kind).toBe('differences');
    if (result.kind !== 'differences') throw new Error('expected differences');
    const clash = result.chunks.filter((chunk) => chunk.kind === 'difference');
    expect(clash).toHaveLength(1);
  });

  it('asks when the other side undid its change', () => {
    const { base, device, server } = trio(['one', 'two', 'three']);
    edit(device, 1, 'two offline');
    const undo = new Y.UndoManager(body(server));
    edit(server, 1, 'two by others');
    undo.undo();
    expect(wordsOf(server)).toEqual(['one', 'two', 'three']);
    expect(check({ device, server, base }).kind).toBe('differences');
    undo.destroy();
  });
});
