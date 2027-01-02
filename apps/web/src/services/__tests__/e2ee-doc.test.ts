import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ENTRY_KIND_SNAPSHOT, ENTRY_KIND_UPDATE, readEntryKind } from '@librediary/shared/utils';
import {
  BRIDGE_DEFAULTS,
  BridgeStoppedError,
  EntryTooLargeError,
  EnvelopeBridge,
  assertEnvelopeDocument,
  openEnvelopeState,
  sealEnvelopeState,
  type BridgeState,
} from '../e2ee-doc';
import { UnreadableEntryError, type EntryCipher } from '../entry-cipher';
import { body, paragraph } from '@/test/yjs-pages';
import {
  OTHER_KEY,
  cipherOf,
  entriesOf,
  holds,
  relayServer,
  textOf,
  write,
} from '@/test/envelope-pages';

const MARKER = 'ZEBRA-MARKER-7f3a';
let net: ReturnType<typeof relayServer>;

beforeEach(() => {
  net = relayServer();
});
afterEach(() => {
  net.stopAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A cipher whose calls wait until the test lets them go on. */
function heldCipher(base: EntryCipher = cipherOf()) {
  const gates: (() => void)[] = [];
  const gate = () => new Promise<void>((resolve) => gates.push(resolve));
  const cipher: EntryCipher = {
    seal: async (kind, bytes) => {
      const entry = await base.seal(kind, bytes);
      await gate();
      return entry;
    },
    open: async (entry) => {
      const opened = await base.open(entry);
      await gate();
      return opened;
    },
  };
  return {
    cipher,
    /** Wait until `count` calls are held, run `meanwhile`, then let them go. */
    async release(meanwhile: () => void = () => undefined) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
      meanwhile();
      gates.splice(0).forEach((open) => open());
    },
  };
}

/** The page as a new client reads it from the server alone. */
async function freshText(): Promise<string> {
  const { doc, complete } = await openEnvelopeState(Y.encodeStateAsUpdate(net.server), cipherOf());
  expect(complete).toBe(true);
  return textOf(doc);
}

describe('sealEnvelopeState', () => {
  it('makes one snapshot that opens as the same page, and holds no text', async () => {
    const page = new Y.Doc();
    write(page, MARKER);
    const sealed = await sealEnvelopeState(Y.encodeStateAsUpdate(page), cipherOf());

    expect(holds(sealed, MARKER)).toBe(false);
    const envelope = new Y.Doc();
    Y.applyUpdate(envelope, sealed);
    expect(() => assertEnvelopeDocument(envelope)).not.toThrow();
    expect(entriesOf(envelope).map(readEntryKind)).toEqual([ENTRY_KIND_SNAPSHOT]);
    const { doc, complete } = await openEnvelopeState(sealed, cipherOf());
    expect(complete).toBe(true);
    expect(textOf(doc)).toBe(textOf(page));
  });

  it('refuses bytes that are no Yjs state: nobody could open the page', async () => {
    await expect(sealEnvelopeState(new Uint8Array([1, 2, 3]), cipherOf())).rejects.toThrow();
  });
});

describe('two clients', () => {
  it('converge when both edit, and no envelope holds the text', async () => {
    const a = net.client();
    const b = net.client();
    for (let i = 0; i < 10; i++) {
      write(a.inner, `A${i} ${MARKER}`);
      body(b.inner).insert(0, [paragraph(`B${i} ${MARKER}`)]);
      if (i % 3 === 0) await net.settle();
    }
    await net.settle();

    expect(textOf(a.inner)).toBe(textOf(b.inner));
    expect(textOf(a.inner)).toContain(`A9 ${MARKER}`);
    expect(textOf(a.inner)).toContain(`B9 ${MARKER}`);
    for (const doc of [net.server, a.envelope, b.envelope]) {
      expect(holds(Y.encodeStateAsUpdate(doc), MARKER)).toBe(false);
      expect([...doc.share.keys()]).toEqual(['e2ee']);
    }
  });

  it('control: without encryption the same search finds the text', async () => {
    const readable: EntryCipher = {
      seal: async (kind, bytes) => {
        const entry = new Uint8Array(bytes.length + 46);
        entry.set([1, kind]);
        entry.set(bytes, 30);
        return entry;
      },
      open: async () => {
        throw new Error('not used');
      },
    };
    const a = net.client({ cipher: readable });
    write(a.inner, MARKER);
    await a.bridge.flush();
    expect(holds(Y.encodeStateAsUpdate(net.server), MARKER)).toBe(true);
  });

  it('share annotations and the nested maps of a canvas', async () => {
    const a = net.client();
    const b = net.client();
    const shape = new Y.Map<unknown>(Object.entries({ type: 'rect', x: 10 }));
    a.inner.getMap('canvas-elements').set('el1', shape);
    a.inner.getMap('annotations').set('h1', { colour: 'yellow', text: MARKER });
    await net.settle();
    const there = b.inner.getMap<Y.Map<unknown>>('canvas-elements').get('el1')!;
    expect(there.toJSON()).toEqual({ type: 'rect', x: 10 });
    expect(b.inner.getMap('annotations').get('h1')).toEqual({ colour: 'yellow', text: MARKER });

    there.set('x', 99);
    await net.settle();
    expect(shape.get('x')).toBe(99);
    expect(holds(Y.encodeStateAsUpdate(net.server), MARKER)).toBe(false);
  });

  it('share an edit that only deletes', async () => {
    const a = net.client();
    const b = net.client();
    write(a.inner, 'one');
    write(a.inner, 'two');
    await net.settle();
    body(b.inner).delete(0, 1);
    await net.settle();
    expect(textOf(a.inner)).toBe('<paragraph>two</paragraph>');
  });

  it('write no entry for what came from the other one', async () => {
    const a = net.client();
    const b = net.client();
    write(a.inner, 'from A');
    await net.settle();
    await net.settle();
    expect(textOf(b.inner)).toContain('from A');
    expect([a.written(), b.written()]).toEqual([1, 0]);
  });

  it('undo only their own edits, and the undo reaches the other one', async () => {
    const a = net.client();
    const b = net.client();
    const undo = new Y.UndoManager(body(a.inner), { captureTimeout: 0 });
    write(a.inner, 'mine');
    await net.settle();
    write(b.inner, 'theirs');
    await net.settle();

    undo.undo();
    expect(textOf(a.inner)).toBe('<paragraph>theirs</paragraph>');
    expect(undo.undo()).toBeNull();
    await net.settle();
    expect(textOf(b.inner)).toBe('<paragraph>theirs</paragraph>');
    undo.redo();
    await net.settle();
    expect(textOf(b.inner)).toContain('mine');
  });
});

describe('local edits', () => {
  it('made before the first entries are applied are kept', async () => {
    const a = net.client();
    write(a.inner, 'from A');
    await net.settle();

    const b = net.client();
    expect(b.bridge.state.pendingRemote).toBe(1);
    write(b.inner, 'early');
    await net.settle();
    expect(textOf(b.inner)).toContain('early');
    expect(textOf(b.inner)).toContain('from A');
    expect(textOf(a.inner)).toBe(textOf(b.inner));
  });

  it('made before the bridge existed are sealed too', async () => {
    const inner = new Y.Doc();
    write(inner, 'before');
    const a = net.client({ inner });
    expect(a.bridge.state.pendingLocal).toBe(1);
    await a.bridge.flush();
    expect(await freshText()).toContain('before');
  });

  it('made while an entry is sealed go into the next one', async () => {
    const held = heldCipher();
    const a = net.client({ cipher: held.cipher });
    write(a.inner, 'first');
    const flushed = a.bridge.flush();
    await held.release(() => write(a.inner, 'second'));
    await flushed;
    expect(a.bridge.state.pendingLocal).toBe(1);
    const again = a.bridge.flush();
    await held.release();
    await again;
    expect(a.bridge.state.pendingLocal).toBe(0);
    expect(await freshText()).toContain('second');
  });

  it('are sealed after a pause, and at the latest after the longest wait', async () => {
    vi.useFakeTimers();
    const { batchMs, maxWaitMs } = BRIDGE_DEFAULTS;
    const a = net.client({ settings: { batchMs, maxWaitMs } });
    write(a.inner, 'x');
    await vi.advanceTimersByTimeAsync(batchMs - 1);
    expect(a.bridge.state.pendingLocal).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(a.bridge.state.pendingLocal).toBe(0));
    expect(a.written()).toBe(1);

    for (let waited = 0; waited < maxWaitMs; waited += 100) {
      expect(a.written()).toBe(1);
      write(a.inner, 'typing on');
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.waitFor(() => expect(a.written()).toBe(2));
  });

  it('are counted until they are in an entry', async () => {
    const a = net.client();
    const seen: number[] = [];
    const end = a.bridge.subscribe(({ pendingLocal }) => seen.push(pendingLocal));
    write(a.inner, 'one');
    write(a.inner, 'two');
    await a.bridge.flush();
    expect(seen).toEqual([1, 2, 0]);
    end();
    write(a.inner, 'three');
    expect(seen).toHaveLength(3);
  });

  it('stay in the queue when the seal fails, and go out on the next try', async () => {
    vi.useFakeTimers();
    const good = cipherOf();
    const seal = vi.fn<EntryCipher['seal']>().mockRejectedValue(new Error('locked'));
    const a = net.client({ cipher: { ...good, seal } });
    write(a.inner, 'kept');
    await expect(a.bridge.flush()).rejects.toThrow('locked');
    await expect(a.bridge.flush()).rejects.toThrow('locked');
    expect(a.bridge.state).toMatchObject({
      pendingLocal: 1,
      localProblem: { kind: 'seal-failed' },
    });
    expect(a.problems).toHaveLength(1);
    expect(entriesOf(a.envelope).length).toBe(0);

    seal.mockImplementation(good.seal);
    write(a.inner, 'later');
    await vi.advanceTimersByTimeAsync(BRIDGE_DEFAULTS.retryMs);
    await vi.waitFor(() => expect(a.bridge.state.pendingLocal).toBe(0));
    expect(a.bridge.state.localProblem).toBeNull();
    expect(await freshText()).toBe(textOf(a.inner));
  });

  it('above the largest entry are reported and kept, with the edits after them', async () => {
    const a = net.client({ maxEntryBytes: 2_000 });
    write(a.inner, 'small');
    write(a.inner, 'x'.repeat(3_000));
    write(a.inner, 'after');
    await expect(a.bridge.flush()).rejects.toThrow(EntryTooLargeError);
    await expect(a.bridge.flush()).rejects.toThrow(EntryTooLargeError);
    expect(a.bridge.state).toMatchObject({
      pendingLocal: 2,
      localProblem: { kind: 'update-too-large' },
    });
    expect(a.problems.map(({ kind }) => kind)).toEqual(['update-too-large']);
    expect(await freshText()).toBe('<paragraph>small</paragraph>');
    expect(textOf(a.inner)).toContain('after');
  });

  it('that fit only one by one go out in more entries', async () => {
    const a = net.client({ maxEntryBytes: 2_000 });
    for (const letter of 'abcde') write(a.inner, letter.repeat(1_000));
    await a.bridge.flush();
    expect(entriesOf(a.envelope).length).toBeGreaterThan(1);
    expect(
      entriesOf(a.envelope)
        .toArray()
        .every(({ length }) => length <= 2_000)
    ).toBe(true);
    expect(await freshText()).toBe(textOf(a.inner));
  });

  it('are written once when an observer of the envelope document throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = net.client();
    entriesOf(a.envelope).observe(() => {
      throw new Error('broken observer');
    });
    write(a.inner, 'once');
    await a.bridge.flush();
    expect(a.bridge.state.pendingLocal).toBe(0);
    expect(entriesOf(a.envelope).length).toBe(1);
    expect(log).toHaveBeenCalled();
  });

  it('are not lost by a listener that throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = net.client();
    a.bridge.subscribe(() => {
      throw new Error('broken listener');
    });
    write(a.inner, 'kept');
    await a.bridge.flush();
    expect(await freshText()).toContain('kept');
  });
});

describe('offline', () => {
  it('both sides edit, the device reloads and reconnects: nothing is lost, and nobody writes again', async () => {
    const a = net.client();
    const b = net.client();
    write(a.inner, 'base');
    await net.settle();

    a.disconnect();
    write(a.inner, `offline ${MARKER}`);
    body(a.inner).delete(0, 1);
    await a.bridge.flush();
    const disk = Y.encodeStateAsUpdate(a.envelope);
    expect(holds(disk, MARKER)).toBe(false);
    a.bridge.stop();
    write(b.inner, 'online');
    await b.bridge.flush();

    const envelope = new Y.Doc();
    Y.applyUpdate(envelope, disk);
    const settings = { batchMs: 5, maxWaitMs: 10 };
    const reloaded = net.client({ envelope, settings });
    await net.settle(reloaded, b);
    expect(textOf(reloaded.inner)).toBe(textOf(b.inner));
    expect(textOf(b.inner)).toContain(`offline ${MARKER}`);
    expect(textOf(b.inner)).toContain('online');
    expect(textOf(b.inner)).not.toContain('base');

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(reloaded.written()).toBe(0);
    expect(b.written()).toBe(1);
    expect(entriesOf(net.server).length).toBe(3);
  });

  it('a compaction by the others meanwhile loses nothing of either side', async () => {
    const a = net.client();
    const b = net.client();
    for (let i = 0; i < 5; i++) {
      write(a.inner, `p${i}`);
      await net.settle();
    }
    b.disconnect();
    write(b.inner, 'b-offline');
    await b.bridge.flush();
    write(a.inner, 'a-after');
    expect(await a.bridge.compact()).toBe(true);
    b.connect();
    await net.settle();
    expect(textOf(a.inner)).toBe(textOf(b.inner));
    for (const text of ['p0', 'p4', 'b-offline', 'a-after']) {
      expect(await freshText()).toContain(text);
    }
  });
});

describe('compaction', () => {
  it('by two clients at once loses nothing', async () => {
    const a = net.client();
    const b = net.client();
    for (let i = 0; i < 10; i++) {
      write(i % 2 ? a.inner : b.inner, `p${i}`);
      await net.settle();
    }
    a.disconnect();
    b.disconnect();
    expect(await Promise.all([a.bridge.compact(), b.bridge.compact()])).toEqual([true, true]);
    a.connect();
    b.connect();
    await net.settle();
    expect(entriesOf(net.server).length).toBe(2);
    expect(await freshText()).toBe(textOf(a.inner));
    expect(textOf(b.inner)).toBe(textOf(a.inner));
    for (let i = 0; i < 10; i++) expect(textOf(a.inner)).toContain(`p${i}`);

    expect(await a.bridge.compact()).toBe(true);
    expect(entriesOf(net.server).length).toBe(1);
    expect(await freshText()).toBe(textOf(a.inner));
  });

  it.each(['another client', 'this client'])(
    'keeps an edit that %s makes after the state was taken',
    async (who) => {
      const held = heldCipher();
      const other = net.client();
      write(other.inner, 'one');
      await other.bridge.flush();
      write(other.inner, 'two');
      await other.bridge.flush();
      const late = net.client({ offline: true });
      write(late.inner, 'late');
      await late.bridge.flush();

      const a = net.client({ cipher: held.cipher });
      const applied = a.bridge.whenApplied();
      await held.release();
      await held.release();
      await applied;

      const compacted = a.bridge.compact();
      await held.release(() => {
        if (who === 'this client') write(a.inner, 'late');
        else late.connect();
      });
      expect(await compacted).toBe(true);
      const flushed = a.bridge.flush();
      await held.release();
      await flushed;
      expect(await freshText()).toContain('late');
      expect(await freshText()).toContain('two');
    }
  );

  it('deletes and adds in one update of the envelope document', async () => {
    const a = net.client();
    for (const text of ['one', 'two', 'three']) {
      write(a.inner, text);
      await a.bridge.flush();
    }
    const lengths: number[] = [];
    a.envelope.on('update', () => lengths.push(entriesOf(a.envelope).length));
    await a.bridge.compact();
    expect(lengths).toEqual([1]);
    expect(readEntryKind(entriesOf(a.envelope).get(0))).toBe(ENTRY_KIND_SNAPSHOT);
  });

  it('starts by itself after too many entries, after a random wait', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const a = net.client({ settings: { compactEntries: 5 } });
    for (let i = 0; i < 6; i++) {
      write(a.inner, `p${i}`);
      await a.bridge.flush();
    }
    await vi.advanceTimersByTimeAsync(BRIDGE_DEFAULTS.compactMaxDelayMs / 2 - 1);
    expect(entriesOf(net.server).length).toBe(6);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(entriesOf(net.server).length).toBe(1));
    expect(await freshText()).toBe(textOf(a.inner));
  });

  it('starts after entries above twice the snapshot, and not again for the next edit', async () => {
    const settings = { compactMinBytes: 1_000, compactMaxDelayMs: 0 };
    const a = net.client({ settings });
    write(a.inner, 'x'.repeat(1_500));
    await a.bridge.flush();
    write(a.inner, 'y'.repeat(1_500));
    await a.bridge.flush();
    await vi.waitFor(() => expect(entriesOf(net.server).length).toBe(1));
    write(a.inner, 'z');
    await a.bridge.flush();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(entriesOf(net.server).length).toBe(2);
  });

  it('is left to the client that did it first', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const settings = { compactEntries: 3 };
    const a = net.client({ settings });
    const b = net.client({ settings });
    for (let i = 0; i < 3; i++) {
      write(a.inner, `p${i}`);
      await net.settle();
    }
    random.mockReturnValue(0.9);
    write(b.inner, 'from B');
    await net.settle(b, a);
    random.mockReturnValue(0);
    write(a.inner, 'from A');
    await net.settle(a, b);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(entriesOf(net.server).length).toBe(1));
    await b.bridge.whenApplied();
    await vi.advanceTimersByTimeAsync(BRIDGE_DEFAULTS.compactMaxDelayMs);
    await b.bridge.flush();
    expect(a.written()).toBe(5);
    expect(b.written()).toBe(1);
  });

  it('is not done by a client that only reads', async () => {
    const a = net.client();
    const reader = net.client({ settings: { compactEntries: 2, compactMaxDelayMs: 0 } });
    for (let i = 0; i < 5; i++) {
      write(a.inner, `p${i}`);
      await net.settle();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reader.written()).toBe(0);
  });

  it('above the largest entry is reported once, and the page goes on', async () => {
    const settings = { compactEntries: 3, compactMaxDelayMs: 0 };
    const a = net.client({ maxEntryBytes: 1_000, settings });
    for (let i = 0; i < 6; i++) {
      write(a.inner, `${i}`.repeat(400));
      await a.bridge.flush();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(a.problems.map(({ kind }) => kind)).toEqual(['snapshot-too-large']);
    expect(entriesOf(net.server).length).toBe(6);
    expect(await freshText()).toBe(textOf(a.inner));
  });

  it('that cannot be sealed changes nothing', async () => {
    const good = cipherOf();
    const a = net.client({
      cipher: {
        ...good,
        seal: (kind, bytes) =>
          kind === ENTRY_KIND_SNAPSHOT
            ? Promise.reject(new Error('locked'))
            : good.seal(kind, bytes),
      },
    });
    write(a.inner, 'one');
    await a.bridge.flush();
    write(a.inner, 'two');
    expect(await a.bridge.compact()).toBe(false);
    expect(a.problems.map(({ kind }) => kind)).toEqual(['compaction-failed']);
    expect(entriesOf(net.server).length).toBe(2);
    expect(await freshText()).toBe(textOf(a.inner));
  });
});

describe('entries that do not open', () => {
  it('are skipped, reported once each, and survive a compaction', async () => {
    const a = net.client();
    const stranger = net.client({ cipher: cipherOf(OTHER_KEY) });
    write(stranger.inner, 'under another key');
    await stranger.bridge.flush();
    const damaged = await cipherOf().seal(ENTRY_KIND_UPDATE, new Uint8Array([0, 0]));
    damaged[damaged.length - 1]! ^= 1;
    entriesOf(net.server).push([damaged]);
    // Sealed well, but not an update
    const nonsense = await cipherOf().seal(ENTRY_KIND_UPDATE, new Uint8Array([9, 9, 9]));
    entriesOf(net.server).push([nonsense]);
    await a.bridge.whenApplied();
    a.disconnect();
    a.connect();
    for (const text of ['one', 'two']) {
      write(a.inner, text);
      await a.bridge.flush();
    }
    expect(a.problems.map(({ kind }) => kind)).toEqual(Array(3).fill('unreadable-entry'));
    expect(a.bridge.state).toMatchObject({ unreadable: 3, pendingRemote: 0 });

    expect(await a.bridge.compact()).toBe(true);
    const left = entriesOf(net.server).toArray();
    expect(left).toHaveLength(4);
    expect(left).toContainEqual(damaged);
    expect(left).toContainEqual(nonsense);
    expect(textOf(a.inner)).toBe('<paragraph>one</paragraph><paragraph>two</paragraph>');
  });

  it('cannot hide or remove a good entry by taking its salt and IV', async () => {
    const good = await (async () => {
      const source = new Y.Doc();
      write(source, 'the good one');
      return cipherOf().seal(ENTRY_KIND_UPDATE, Y.encodeStateAsUpdate(source));
    })();
    const copycat = good.slice();
    copycat[copycat.length - 1]! ^= 1;
    entriesOf(net.server).push([copycat, good]);
    const a = net.client();
    await a.bridge.whenApplied();
    expect(textOf(a.inner)).toContain('the good one');
    write(a.inner, 'more');
    await a.bridge.compact();
    expect(entriesOf(net.server).toArray()).toContainEqual(copycat);
    expect(a.bridge.state.unreadable).toBe(1);
  });

  it('do not count for the next compaction', async () => {
    entriesOf(net.server).push(Array.from({ length: 10 }, () => new Uint8Array(64).fill(1)));
    const a = net.client({ settings: { compactEntries: 5, compactMaxDelayMs: 0 } });
    for (const text of ['one', 'two', 'three']) {
      write(a.inner, text);
      await a.bridge.flush();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(a.written()).toBe(3);
  });

  it('take nothing with them: a change that builds on one survives a compaction', async () => {
    // `writer` seals one edit under a key that `a` lacks, and the next one under the common key
    let key = OTHER_KEY;
    const both: EntryCipher = {
      seal: (kind, bytes) => cipherOf(key).seal(kind, bytes),
      open: (entry) =>
        cipherOf()
          .open(entry)
          .catch(() => cipherOf(OTHER_KEY).open(entry)),
    };
    const writer = net.client({ cipher: both });
    write(writer.inner, 'first');
    await writer.bridge.flush();
    key = new Uint8Array(32).fill(7);
    write(writer.inner, 'second');
    body(writer.inner).delete(0, 1);
    await writer.bridge.flush();

    const a = net.client();
    write(a.inner, 'from A');
    await a.bridge.whenApplied();
    expect(textOf(a.inner)).not.toContain('second');
    expect(await a.bridge.compact()).toBe(true);
    expect(entriesOf(net.server).length).toBe(2);

    const reader = await openEnvelopeState(Y.encodeStateAsUpdate(net.server), both);
    expect(reader.complete).toBe(true);
    expect(textOf(reader.doc)).toContain('second');
    expect(textOf(reader.doc)).toContain('from A');
    expect(textOf(reader.doc)).not.toContain('first');
    expect((await openEnvelopeState(Y.encodeStateAsUpdate(net.server), cipherOf())).complete).toBe(
      false
    );
  });

  it('because the key is not there now are tried again, and stop compaction until then', async () => {
    vi.useFakeTimers();
    const writer = net.client();
    write(writer.inner, 'one');
    await writer.bridge.flush();
    const good = cipherOf();
    const open = vi.fn<EntryCipher['open']>(good.open);
    const a = net.client({ cipher: { ...good, open } });
    await a.bridge.whenApplied();
    write(a.inner, 'mine');
    await a.bridge.flush();

    open.mockRejectedValue(new Error('no answer'));
    write(writer.inner, 'two');
    await writer.bridge.flush();
    const applied = a.bridge.whenApplied();
    expect(await a.bridge.compact()).toBe(false);
    expect(a.bridge.state).toMatchObject({
      pendingRemote: 1,
      unreadable: 0,
      remoteProblem: { kind: 'open-failed' },
    });
    expect(a.problems.map(({ kind }) => kind)).toEqual(['open-failed']);
    expect(entriesOf(net.server).length).toBe(3);

    open.mockImplementation(good.open);
    await vi.advanceTimersByTimeAsync(BRIDGE_DEFAULTS.retryMs);
    await applied;
    expect(a.bridge.state.remoteProblem).toBeNull();
    expect(textOf(a.inner)).toContain('two');
    expect(await a.bridge.compact()).toBe(true);
  });

  it('of an unknown format stop compaction: a newer app wrote them', async () => {
    const newer = new Uint8Array(64).fill(1);
    newer[0] = 2;
    entriesOf(net.server).push([newer]);
    const a = net.client();
    for (const text of ['one', 'two']) {
      write(a.inner, text);
      await a.bridge.flush();
    }
    expect(a.bridge.state.unreadable).toBe(1);
    expect(await a.bridge.compact()).toBe(false);
    expect(entriesOf(net.server).length).toBe(3);
  });
});

describe('stop', () => {
  it('during a seal writes nothing, and the lost edit is still counted', async () => {
    const held = heldCipher();
    const a = net.client({ cipher: held.cipher });
    write(a.inner, 'too late');
    const flushed = expect(a.bridge.flush()).rejects.toThrow(BridgeStoppedError);
    await held.release(() => a.bridge.stop());
    await flushed;
    expect(entriesOf(a.envelope).length).toBe(0);
    expect(a.bridge.state).toMatchObject({ stopped: true, pendingLocal: 1 });
    await expect(a.bridge.flush()).rejects.toThrow(BridgeStoppedError);
  });

  it('during an open leaves the page as it is', async () => {
    const writer = net.client();
    write(writer.inner, 'secret');
    await writer.bridge.flush();
    const held = heldCipher();
    const a = net.client({ cipher: held.cipher });
    const applied = expect(a.bridge.whenApplied()).rejects.toThrow(BridgeStoppedError);
    await held.release(() => a.bridge.stop());
    await applied;
    await expect(a.bridge.whenApplied()).rejects.toThrow(BridgeStoppedError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(textOf(a.inner)).toBe('');
  });

  it('during a compaction leaves the entries as they are', async () => {
    const writer = net.client();
    for (const text of ['one', 'two']) {
      write(writer.inner, text);
      await writer.bridge.flush();
    }
    const held = heldCipher();
    const a = net.client({ cipher: held.cipher });
    const applied = a.bridge.whenApplied();
    await held.release();
    await held.release();
    await applied;
    const compacted = a.bridge.compact();
    await held.release(() => a.bridge.stop());
    expect(await compacted).toBe(false);
    expect(entriesOf(net.server).length).toBe(2);
  });

  it('ends the timers and both directions, and may be called twice', async () => {
    vi.useFakeTimers();
    const settings = { batchMs: 10, maxWaitMs: 20, compactEntries: 1 };
    const a = net.client({ settings });
    const b = net.client();
    const states: BridgeState[] = [];
    a.bridge.subscribe((state) => states.push(state));
    for (const text of ['one', 'two', 'three']) {
      write(a.inner, text);
      await a.bridge.flush();
    }
    write(a.inner, 'waiting');
    a.bridge.stop();
    a.bridge.stop();
    expect(states.at(-1)).toMatchObject({ stopped: true, pendingLocal: 1 });
    expect(states.filter(({ stopped }) => stopped)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    write(a.inner, 'after the stop');
    write(b.inner, 'from B');
    await b.bridge.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.written()).toBe(3);
    expect(textOf(a.inner)).not.toContain('from B');
  });
});

describe('the documents', () => {
  const options = { cipher: cipherOf(), maxEntryBytes: 1_000 };

  it('that cannot be right are refused', () => {
    const doc = new Y.Doc();
    const readable = new Y.Doc();
    write(readable, 'a readable page');
    const make = (envelope: Y.Doc, inner = new Y.Doc(), maxEntryBytes = 1_000) =>
      new EnvelopeBridge({ ...options, envelope, inner, maxEntryBytes });
    expect(() => make(doc, doc)).toThrow('two documents');
    expect(() => make(new Y.Doc({ gc: false }))).toThrow('garbage collection');
    expect(() => make(readable)).toThrow('not the envelope document');
    expect(() => make(doc, new Y.Doc(), 46)).toThrow('maximum entry size');
    expect(() => make(doc, new Y.Doc(), Number.NaN)).toThrow('maximum entry size');
  });

  it('openEnvelopeState() refuses a readable page, and says when it could not read all', async () => {
    const readable = new Y.Doc();
    write(readable, 'a readable page');
    await expect(openEnvelopeState(Y.encodeStateAsUpdate(readable), cipherOf())).rejects.toThrow(
      'not the envelope document'
    );

    const a = net.client();
    write(a.inner, 'one');
    await a.bridge.flush();
    const state = Y.encodeStateAsUpdate(net.server);
    expect(textOf((await openEnvelopeState(state, cipherOf())).doc)).toBe(textOf(a.inner));
    const wrong = await openEnvelopeState(state, cipherOf(OTHER_KEY));
    expect([wrong.complete, textOf(wrong.doc)]).toEqual([false, '']);
    const locked = { ...cipherOf(), open: () => Promise.reject(new Error('locked')) };
    await expect(openEnvelopeState(state, locked)).rejects.toThrow('locked');
    expect(new UnreadableEntryError('x').cause).toBe('x');
  });
});

describe('a member who may only read', () => {
  it('seals nothing, and sends the held changes with the first edit', async () => {
    const reader = net.client({ readOnly: true });
    const other = net.client();
    write(reader.inner, 'held');
    await net.settle();
    expect(reader.written()).toBe(0);
    expect(reader.bridge.state.pendingLocal).toBe(0);
    reader.bridge.setReadOnly(false);
    write(reader.inner, 'edit');
    await net.settle();
    expect(textOf(other.inner)).toContain('held');
    expect(textOf(other.inner)).toContain('edit');
  });

  it('still counts an edit from before the right was taken away', async () => {
    const member = net.client();
    write(member.inner, 'an edit');
    member.bridge.setReadOnly(true);
    write(member.inner, 'no edit');
    await expect(member.bridge.flush()).rejects.toThrow('may only be read');
    expect(member.bridge.state.pendingLocal).toBe(1);
    expect(member.written()).toBe(0);
  });

  it('writes nothing when the right goes during a seal, and compacts nothing', async () => {
    const held = heldCipher();
    const member = net.client({ cipher: held.cipher });
    write(member.inner, 'an edit');
    const flushed = member.bridge.flush();
    await held.release(() => member.bridge.setReadOnly(true));
    await expect(flushed).rejects.toThrow('may only be read');
    expect(member.written()).toBe(0);
    expect(member.bridge.state.localProblem).toBeNull();
    expect(await member.bridge.compact()).toBe(false);
  });
});

describe('assertEnvelopeDocument()', () => {
  const entry = () => cipherOf().seal(ENTRY_KIND_UPDATE, new Uint8Array([0, 0]));

  it('accepts entries, deleted entries and an empty document', async () => {
    const doc = new Y.Doc();
    expect(() => assertEnvelopeDocument(doc)).not.toThrow();
    entriesOf(doc).push([await entry(), await entry()]);
    entriesOf(doc).delete(0);
    expect(() => assertEnvelopeDocument(doc)).not.toThrow();
  });

  it.each<[string, (doc: Y.Doc) => void]>([
    ['a page', (doc) => write(doc, MARKER)],
    ['a text in the array', (doc) => doc.getArray<unknown>('e2ee').push([new Y.Text(MARKER)])],
    ['a string in the array', (doc) => doc.getArray<unknown>('e2ee').push([MARKER])],
    ['other bytes', (doc) => entriesOf(doc).push([new TextEncoder().encode(MARKER.repeat(5))])],
    ['a map', (doc) => doc.getMap('e2ee').set('text', MARKER)],
    [
      'a part that waits for a missing one',
      (doc) => {
        const page = new Y.Doc();
        write(page, 'first');
        const first = Y.encodeStateVector(page);
        write(page, MARKER);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(page, first));
      },
    ],
  ])('refuses %s', (_name, fill) => {
    const doc = new Y.Doc();
    fill(doc);
    expect(() => assertEnvelopeDocument(doc)).toThrow();
  });
});

describe('random edits, compactions and lost connections', () => {
  /** mulberry32 */
  function randomOf(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it.each([1, 2, 3, 4, 5])('converge with the seed %i', async (seed) => {
    const random = randomOf(seed);
    const below = (limit: number) => Math.floor(random() * limit);
    vi.spyOn(Math, 'random').mockImplementation(random);
    const doc = (id: number) => Object.assign(new Y.Doc(), { clientID: id });
    const clients = [1, 2, 3].map((n) => ({
      ...net.client({ envelope: doc(n), inner: doc(n + 10) }),
      online: true,
    }));
    const added = new Set<string>();
    const removed = new Set<string>();

    type Member = (typeof clients)[number];
    const add = (at: Member, step: number) => {
      const text = `s${step}.`;
      body(at.inner).insert(below(body(at.inner).length + 1), [paragraph(text)]);
      added.add(text);
    };
    const remove = (at: Member) => {
      const page = body(at.inner);
      if (page.length === 0) return;
      const index = below(page.length);
      removed.add((page.get(index) as Y.XmlElement).get(0).toString());
      page.delete(index);
    };
    const flush = (at: Member) => at.bridge.flush();
    // Not awaited: it runs while the others go on
    const compact = (at: Member) => void at.bridge.compact();
    const toggle = (at: Member) => {
      if (at.online) at.disconnect();
      else at.connect();
      at.online = !at.online;
    };
    const wait = (at: Member) => at.bridge.whenApplied();
    const often = [add, add, add, add, add, remove, remove, flush, flush, compact, toggle, wait];
    for (let step = 0; step < 150; step++) {
      await often[below(often.length)]!(clients[below(3)]!, step);
    }
    for (const at of clients) if (!at.online) at.connect();
    await net.settle();
    await net.settle();

    const text = textOf(clients[0]!.inner);
    for (const { inner, problems } of clients) {
      expect(textOf(inner)).toBe(text);
      expect(problems).toEqual([]);
    }
    for (const one of added) expect(text.includes(`>${one}<`)).toBe(!removed.has(one));
    expect(await freshText()).toBe(text);
    const length = entriesOf(net.server).length;
    await net.settle();
    expect(entriesOf(net.server).length).toBe(length);
  });
});
