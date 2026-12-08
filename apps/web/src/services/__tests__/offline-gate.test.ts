// @vitest-environment jsdom
// The decision before a live page syncs: when the device may sync, when it must wait, and when
// its offline edits are kept and the member is asked. Real Yjs, real schema, a real local database.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { copyOf, edit, pageOf, trio } from '@/test/yjs-pages';
import { closeLocalDb } from '../local-db';
import { GAP_LIMIT_MS, writeBase, writeGap, type OfflineTarget } from '../offline-base';
import { checkKeptPage, runGate, type GateInput } from '../offline-gate';

let wrapper: VueWrapper;
let schema: Schema;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  schema = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!.schema;
});
afterAll(() => wrapper.unmount());

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});
afterEach(async () => {
  await closeLocalDb();
  vi.unstubAllGlobals();
});

const target: OfflineTarget = {
  userId: 'user-1',
  orgId: 'org-1',
  pageId: 'page-1',
  lineage: 'line-a',
  cipher: null,
};
const NOW = 1_000_000;
const LONG_AGO = NOW - GAP_LIMIT_MS - 1;

/** A gate with a server that answers with `server`, and a count of how often it was read. */
function gateFor(device: Y.Doc, server: Y.Doc | Error, over: Partial<GateInput> = {}) {
  const reads = vi.fn(async () => {
    if (server instanceof Error) throw server;
    return { doc: copyOf(server), readOnly: false };
  });
  const input: GateInput = {
    target,
    device,
    schema: () => schema,
    readServer: reads,
    now: NOW,
    isCurrent: () => true,
    ...over,
  };
  return { reads, run: () => runGate(input) };
}

async function keepBase(base: Y.Doc) {
  await writeBase(target, Y.encodeStateAsUpdate(base));
}

describe('a device with nothing to check', () => {
  it('attaches with no read of the server when the device holds nothing', async () => {
    const { reads, run } = gateFor(new Y.Doc(), new Error('never read'));
    expect(await run()).toEqual({ kind: 'attach', reason: 'empty' });
    expect(reads).not.toHaveBeenCalled();
  });

  it('attaches with no read of the server when the device did not change since the base', async () => {
    const { base, device } = trio(['one']);
    await keepBase(base);
    const { reads, run } = gateFor(device, new Error('never read'));
    expect(await run()).toEqual({ kind: 'attach', reason: 'no-edits' });
    expect(reads).not.toHaveBeenCalled();
  });

  it('attaches with no read when the gap was 30 seconds or less', async () => {
    const { base, device, server } = trio(['one', 'two']);
    await keepBase(base);
    edit(device, 0, 'one offline');
    edit(server, 0, 'one by others');
    await writeGap(target, { since: NOW - GAP_LIMIT_MS, edited: true });
    const { reads, run } = gateFor(device, server);
    expect(await run()).toEqual({ kind: 'attach', reason: 'short-gap' });
    expect(reads).not.toHaveBeenCalled();
  });

  it('checks when the gap was longer than 30 seconds, and when it is unknown', async () => {
    const { base, device, server } = trio(['one', 'two']);
    await keepBase(base);
    edit(device, 0, 'one offline');
    edit(server, 0, 'one by others');
    await writeGap(target, { since: LONG_AGO, edited: true });
    const long = gateFor(device, server);
    expect((await long.run()).kind).toBe('keep-device');
    expect(long.reads).toHaveBeenCalledTimes(1);
  });
});

describe('after a gap that needs the check', () => {
  beforeEach(() => {
    // The gap record is read by every case below
  });

  async function setUp(start: string[] = ['one', 'two', 'three']) {
    const docs = trio(start);
    await keepBase(docs.base);
    await writeGap(target, { since: LONG_AGO, edited: true });
    return docs;
  }

  it('attaches when the server holds the edits already, or did not change', async () => {
    const { device, server } = await setUp();
    edit(device, 0, 'one offline');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(device));
    expect((await gateFor(device, server).run()).kind).toBe('attach');

    const quiet = await setUp();
    edit(quiet.device, 0, 'one offline');
    expect(await gateFor(quiet.device, quiet.server).run()).toEqual({
      kind: 'attach',
      reason: 'send',
    });
  });

  it('attaches a merge of changes in different blocks, with no question', async () => {
    const { device, server } = await setUp(['one', 'two', 'three', 'four']);
    edit(device, 0, 'one offline');
    edit(server, 3, 'four by others');
    const outcome = await gateFor(device, server).run();
    expect(outcome.kind).toBe('attach');
    if (outcome.kind === 'attach') expect(outcome.reason).toBe('merged');
  });

  it('keeps the device when one block changed on both sides', async () => {
    const { device, server } = await setUp();
    edit(device, 1, 'two offline');
    edit(server, 1, 'two by others');
    const outcome = await gateFor(device, server).run();
    expect(outcome).toMatchObject({ kind: 'keep-device', reason: 'differences' });
    if (outcome.kind === 'keep-device') expect(outcome.base).not.toBeNull();
  });

  it('asks, and never picks a side, when there is no base', async () => {
    const { device, server } = trio(['one', 'two']);
    edit(device, 0, 'one offline');
    edit(server, 1, 'two by others');
    const outcome = await gateFor(device, server).run();
    expect(outcome).toMatchObject({ kind: 'keep-device', reason: 'differences', base: null });
  });

  it('keeps the offline edits of a member who may only read, and sends nothing', async () => {
    const { device, server } = await setUp();
    edit(device, 0, 'one offline');
    const read = {
      readServer: async () => ({ doc: copyOf(server), readOnly: true }),
    };
    expect(await gateFor(device, server, read).run()).toMatchObject({
      kind: 'keep-device',
      reason: 'view-only',
    });
    // The same member, with the edits already on the server: nothing to keep
    const held = await setUp();
    edit(held.device, 0, 'one offline');
    Y.applyUpdate(held.server, Y.encodeStateAsUpdate(held.device));
    const done = await gateFor(held.device, held.server, {
      readServer: async () => ({ doc: copyOf(held.server), readOnly: true }),
    }).run();
    expect(done.kind).toBe('attach');
  });

  it('keeps the device when the server state cannot be read as blocks', async () => {
    const { device, server } = await setUp();
    edit(device, 0, 'one offline');
    server.getMap('mystery').set('a', 1);
    edit(server, 2, 'three by others');
    expect(await gateFor(device, server).run()).toMatchObject({
      kind: 'keep-device',
      reason: 'unreadable',
    });
  });

  it('waits, and attaches nothing, when the server cannot be read (offline, or no session)', async () => {
    const { device } = await setUp();
    edit(device, 0, 'one offline');
    const outcome = await gateFor(device, new Error('offline')).run();
    expect(outcome).toMatchObject({ kind: 'wait', reason: 'offline' });
  });

  it('waits while there is no editor to read the blocks with', async () => {
    const { device, server } = await setUp();
    edit(device, 0, 'one offline');
    edit(server, 2, 'three by others');
    const outcome = await gateFor(device, server, { schema: () => null }).run();
    expect(outcome).toMatchObject({ kind: 'wait', reason: 'no-editor' });
  });

  it('gives no answer for a page that was left while it read', async () => {
    const { device, server } = await setUp();
    edit(device, 0, 'one offline');
    let current = true;
    const outcome = await gateFor(device, server, {
      isCurrent: () => current,
      readServer: async () => {
        current = false;
        return { doc: copyOf(server), readOnly: false };
      },
    }).run();
    expect(outcome).toEqual({ kind: 'wait', reason: 'stale' });
  });

  it('does not change the device or the server', async () => {
    const { device, server } = await setUp();
    edit(device, 1, 'two offline');
    edit(server, 1, 'two by others');
    const before = [Y.encodeStateAsUpdate(device), Y.encodeStateAsUpdate(server)];
    await gateFor(device, server).run();
    expect(Y.encodeStateAsUpdate(device)).toEqual(before[0]);
    expect(Y.encodeStateAsUpdate(server)).toEqual(before[1]);
  });
});

describe('a base that cannot be used', () => {
  it('is no base: the check asks about blocks that differ', async () => {
    const { device, server } = trio(['one', 'two']);
    // A base that the device did not grow from
    await keepBase(pageOf(['one offline', 'two']));
    edit(device, 0, 'one offline');
    edit(server, 1, 'two by others');
    const outcome = await gateFor(device, server).run();
    expect(outcome).toMatchObject({ kind: 'keep-device', reason: 'differences' });
  });
});

describe('the gap after a reload', () => {
  async function reload() {
    // The tab closes: the database is shut, and the next page load opens it again
    await closeLocalDb();
  }

  it('still applies the 30 second rule to a gap noted before the reload', async () => {
    const short = trio(['one', 'two']);
    await keepBase(short.base);
    edit(short.device, 0, 'one offline');
    await writeGap(target, { since: NOW - 5_000, edited: true });
    await reload();
    const quick = gateFor(short.device, new Error('never read'));
    expect(await quick.run()).toEqual({ kind: 'attach', reason: 'short-gap' });
    expect(quick.reads).not.toHaveBeenCalled();

    await writeGap(target, { since: LONG_AGO, edited: true });
    await reload();
    edit(short.server, 0, 'one by others');
    const long = gateFor(short.device, short.server);
    expect(await long.run()).toMatchObject({ kind: 'keep-device', reason: 'differences' });
    expect(long.reads).toHaveBeenCalledTimes(1);
  });

  it('checks a device with edits when no gap was noted at all', async () => {
    const { base, device, server } = trio(['one', 'two']);
    await keepBase(base);
    edit(device, 0, 'one offline');
    edit(server, 0, 'one by others');
    const unknown = gateFor(device, server);
    expect(await unknown.run()).toMatchObject({ kind: 'keep-device', reason: 'differences' });
    expect(unknown.reads).toHaveBeenCalledTimes(1);
  });
});

describe('a kept page, refreshed with no page open', () => {
  function keptFor(device: Y.Doc, server: Y.Doc | Error, readOnly = false) {
    const reads = vi.fn(async () => {
      if (server instanceof Error) throw server;
      return { doc: copyOf(server), readOnly };
    });
    return { reads, run: () => checkKeptPage({ target, device, readServer: reads }) };
  }

  it('refreshes a copy that holds nothing, or nothing since the base, with no read', async () => {
    const empty = keptFor(new Y.Doc(), new Error('never read'));
    expect(await empty.run()).toBe('refresh');
    const { base, device } = trio(['one']);
    await keepBase(base);
    const quiet = keptFor(device, new Error('never read'));
    expect(await quiet.run()).toBe('refresh');
    expect(empty.reads).not.toHaveBeenCalled();
    expect(quiet.reads).not.toHaveBeenCalled();
  });

  it('refreshes when one side holds all of the other', async () => {
    const { base, device, server } = trio(['one', 'two']);
    await keepBase(base);
    edit(device, 0, 'one offline');
    // The server did not change: the copy is sent
    expect(await keptFor(device, server).run()).toBe('refresh');
    // The server holds the offline edit already
    Y.applyUpdate(server, Y.encodeStateAsUpdate(device));
    edit(server, 1, 'two by others');
    expect(await keptFor(device, server).run()).toBe('refresh');
  });

  it('skips a copy whose edits the server lacks when both changed, also in different blocks', async () => {
    const { base, device, server } = trio(['one', 'two']);
    await keepBase(base);
    edit(device, 0, 'one offline');
    edit(server, 1, 'two by others');
    expect(await keptFor(device, server).run()).toBe('skip');
  });

  it('skips a copy with edits of a member who may only read, whatever the server holds', async () => {
    const { base, device, server } = trio(['one']);
    await keepBase(base);
    edit(device, 0, 'one offline');
    expect(await keptFor(device, server, true).run()).toBe('skip');
  });

  it('skips a copy with edits when there is no base and the server changed', async () => {
    const { device, server } = trio(['one', 'two']);
    edit(device, 0, 'one offline');
    edit(server, 1, 'two by others');
    expect(await keptFor(device, server).run()).toBe('skip');
  });
});
