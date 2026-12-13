/**
 * SPIKE (LD-19.1), never merged. The envelope design against a real Hocuspocus 4.9 server
 * and real providers on a real socket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { ARRAY_NAME } from './bridge.js';
import { WorkspaceKey, sealEntry, KIND_UPDATE } from './envelope.js';
import {
  type Client,
  type SpikeServer,
  ORG,
  connectClient,
  contains,
  innerText,
  pageName,
  randomKey,
  startServer,
} from './harness.js';

const MARKER = 'ZEBRA-MARKER-7f3a';

let srv: SpikeServer;
const clients: Client[] = [];
const extraProviders: HocuspocusProvider[] = [];

beforeEach(async () => {
  srv = await startServer();
});

afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy());
  extraProviders.splice(0).forEach((p) => p.destroy());
  await srv.close();
});

async function client(options: Parameters<typeof connectClient>[1]): Promise<Client> {
  const c = await connectClient(srv, options);
  clients.push(c);
  await vi.waitFor(() => expect(c.provider.isSynced).toBe(true), { timeout: 5000 });
  return c;
}

function paragraph(doc: Y.Doc, text: string, at?: number): void {
  const fragment = doc.getXmlFragment('default');
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  fragment.insert(at ?? fragment.length, [p]);
}

const converged = (a: Client, b: Client) =>
  vi.waitFor(
    () => {
      expect(innerText(a.inner)).toBe(innerText(b.inner));
      expect(innerText(a.inner).length).toBeGreaterThan(0);
    },
    { timeout: 5000 }
  );

async function stored(page = 'p1'): Promise<Uint8Array> {
  // Wait for the debounced store to catch up with the loaded document.
  const doc = srv.server.hocuspocus.documents.get(pageName(page));
  await vi.waitFor(
    () => {
      const bytes = srv.stored.get(pageName(page));
      expect(bytes).toBeDefined();
      if (doc) {
        const check = new Y.Doc();
        Y.applyUpdate(check, bytes!);
        expect(Y.encodeStateVector(check)).toEqual(Y.encodeStateVector(doc));
      }
    },
    { timeout: 3000 }
  );
  return srv.stored.get(pageName(page))!;
}

function serverDocBytes(page = 'p1'): Uint8Array {
  const doc = srv.server.hocuspocus.documents.get(pageName(page));
  if (!doc) throw new Error('document not loaded');
  return Y.encodeStateAsUpdate(doc);
}

describe('two clients, one key', () => {
  it('converge while both edit at once, and the server never holds page text', async () => {
    const key = randomKey();
    const a = await client({ key, batchMs: 30 });
    const b = await client({ key, batchMs: 30 });
    for (let i = 0; i < 20; i += 1) {
      paragraph(a.inner, `A${i} ${MARKER}`);
      paragraph(b.inner, `B${i} ${MARKER}`, 0);
      if (i % 5 === 0) await new Promise((r) => setTimeout(r, 10));
    }
    await a.bridge.flush();
    await b.bridge.flush();
    await converged(a, b);
    expect(innerText(a.inner)).toContain(`A19 ${MARKER}`);
    expect(innerText(a.inner)).toContain(`B19 ${MARKER}`);

    expect(contains(serverDocBytes(), MARKER)).toBe(false);
    const bytes = await stored();
    expect(contains(bytes, MARKER)).toBe(false);
    expect(srv.storeViolations).toEqual([]);
    // The stored doc holds the array only.
    const check = new Y.Doc();
    Y.applyUpdate(check, bytes);
    expect([...check.share.keys()]).toEqual([ARRAY_NAME]);
  });

  it('mutation check: with the bridge bypassed, the same grep finds the marker', async () => {
    srv.guard.enabled = false;
    const key = randomKey();
    const a = await client({ key });
    // Plain Yjs written into the synced doc, as an old client would do.
    paragraph(a.outer, `plain ${MARKER}`);
    await vi.waitFor(() => expect(contains(serverDocBytes(), MARKER)).toBe(true));
    expect(contains(await stored(), MARKER)).toBe(true);
    expect(srv.storeViolations.length).toBeGreaterThan(0);
  });

  it('the canvas map and annotations on the inner doc sync unchanged', async () => {
    const key = randomKey();
    const a = await client({ key });
    const b = await client({ key });
    const elements = a.inner.getMap<Y.Map<unknown>>('canvas-elements');
    const shape = new Y.Map<unknown>();
    shape.set('type', 'rect');
    shape.set('x', 10);
    elements.set('el1', shape);
    a.inner.getMap('annotations').set('h1', { colour: 'yellow', text: MARKER });
    await a.bridge.flush();
    await vi.waitFor(() => {
      const got = b.inner.getMap<Y.Map<unknown>>('canvas-elements').get('el1');
      expect(got?.get('x')).toBe(10);
      expect(b.inner.getMap('annotations').get('h1')).toEqual({ colour: 'yellow', text: MARKER });
    });
    b.inner.getMap<Y.Map<unknown>>('canvas-elements').get('el1')!.set('x', 99);
    await b.bridge.flush();
    await vi.waitFor(() =>
      expect(a.inner.getMap<Y.Map<unknown>>('canvas-elements').get('el1')?.get('x')).toBe(99)
    );
    expect(contains(await stored(), MARKER)).toBe(false);
  });

  it('a delete-only edit travels and converges', async () => {
    const key = randomKey();
    const a = await client({ key });
    const b = await client({ key });
    paragraph(a.inner, 'one');
    paragraph(a.inner, 'two');
    await a.bridge.flush();
    await converged(a, b);
    b.inner.getXmlFragment('default').delete(0, 1);
    await b.bridge.flush();
    await vi.waitFor(() => expect(innerText(a.inner)).toBe('<paragraph>two</paragraph>'));
  });
});

describe('offline client', () => {
  /**
   * Design B (chosen): the device keeps the OUTER doc (entries are already sealed). Offline edits
   * are sealed into local entries at once; on reconnect, Yjs sync of the outer doc sends what the
   * server lacks. Nothing is computed by hand.
   */
  it('design B: A edits offline, B edits online, A reconnects: both converge, no loop', async () => {
    const key = randomKey();
    const a = await client({ key, batchMs: 30 });
    const b = await client({ key, batchMs: 30 });
    paragraph(a.inner, 'base');
    await a.bridge.flush();
    await converged(a, b);

    a.goOffline();
    // Device storage: the outer doc as y-indexeddb would hold it, then a fresh tab.
    paragraph(a.inner, 'offline-A');
    a.inner.getXmlFragment('default').delete(0, 1); // delete-only part of the offline work
    await a.bridge.flush();
    const disk = Y.encodeStateAsUpdate(a.outer);
    expect(contains(disk, 'offline-A')).toBe(false);
    a.destroy();

    paragraph(b.inner, 'online-B');
    await b.bridge.flush();

    const outerA = new Y.Doc();
    Y.applyUpdate(outerA, disk);
    const a2 = await client({ key, outer: outerA, batchMs: 30 });
    await a2.bridge.idle();
    await vi.waitFor(() => {
      expect(innerText(a2.inner)).toContain('offline-A');
      expect(innerText(a2.inner)).toContain('online-B');
      expect(innerText(a2.inner)).not.toContain('base');
    });
    await converged(a2, b);

    // No loop: after convergence, with the batch timers live, no client writes a new entry.
    await new Promise((r) => setTimeout(r, 200));
    const sealedA = a2.bridge.stats.sealed;
    const sealedB = b.bridge.stats.sealed;
    const length = b.bridge.array.length;
    await new Promise((r) => setTimeout(r, 500));
    expect(a2.bridge.stats.sealed).toBe(sealedA);
    expect(b.bridge.stats.sealed).toBe(sealedB);
    expect(b.bridge.array.length).toBe(length);
    expect(a2.bridge.array.length).toBe(length);
    // No echo: a client seals only its own edits. B typed once; the reloaded A typed nothing.
    expect(b.bridge.stats.sealed).toBe(1);
    expect(a2.bridge.stats.sealed).toBe(0);
  });

  /**
   * Design A (rejected): the device keeps only the INNER doc. On reconnect, the client computes
   * a diff against the state vector of the server's entries. Y.encodeStateAsUpdate always
   * carries the full delete set, so the diff is never empty: a client that changed nothing
   * still writes an entry on each reconnect, and must open all entries before it knows the
   * server's state vector.
   */
  it('design A: the diff against the server state is never empty (delete-set case)', async () => {
    const key = await WorkspaceKey.import(ORG, randomKey());
    const inner = new Y.Doc();
    paragraph(inner, 'one');
    paragraph(inner, 'two');
    inner.getXmlFragment('default').delete(0, 1);
    const serverMerged = Y.encodeStateAsUpdate(inner); // the server already has all of it
    const vector = Y.encodeStateVectorFromUpdate(serverMerged);
    const diff = Y.encodeStateAsUpdate(inner, vector);
    const decoded = Y.decodeUpdate(diff);
    expect(decoded.structs.length).toBe(0);
    expect(decoded.ds.clients.size).toBeGreaterThan(0); // still not empty: the delete set
    // The only way to tell it adds nothing: rebuild the server state and compare.
    const server = new Y.Doc();
    Y.applyUpdate(server, serverMerged);
    const before = Y.snapshot(server);
    Y.applyUpdate(server, diff);
    expect(Y.equalSnapshots(before, Y.snapshot(server))).toBe(true);
    expect(await sealEntry(key, KIND_UPDATE, diff)).toBeInstanceOf(Uint8Array);
  });
});

describe('compaction', () => {
  const policy = { maxEntries: 1_000_000, maxBytes: Number.MAX_SAFE_INTEGER };

  it('two clients compact at once: no update is lost', async () => {
    const key = randomKey();
    const a = await client({ key, compaction: policy });
    const b = await client({ key, compaction: policy });
    for (let i = 0; i < 10; i += 1) {
      paragraph(i % 2 ? a.inner : b.inner, `p${i}`);
      await a.bridge.flush();
      await b.bridge.flush();
    }
    await converged(a, b);
    await Promise.all([a.bridge.compact(), b.bridge.compact()]);
    await converged(a, b);
    await vi.waitFor(() => expect(a.bridge.array.length).toBe(b.bridge.array.length));
    for (let i = 0; i < 10; i += 1) expect(innerText(a.inner)).toContain(`p${i}`);
    // A fresh client rebuilds the same text from the server alone.
    const c = await client({ key });
    await vi.waitFor(() => expect(innerText(c.inner)).toBe(innerText(a.inner)));
    expect(a.bridge.array.length).toBeLessThanOrEqual(2);
  });

  it('a client appends while another compacts: the append survives', async () => {
    const key = randomKey();
    const a = await client({ key, compaction: policy });
    const b = await client({ key, compaction: policy });
    for (let i = 0; i < 5; i += 1) {
      paragraph(a.inner, `p${i}`);
      await a.bridge.flush();
    }
    await converged(a, b);
    paragraph(b.inner, 'during-compaction');
    await Promise.all([a.bridge.compact(), b.bridge.flush()]);
    const c = await client({ key });
    await vi.waitFor(() => {
      expect(innerText(c.inner)).toContain('during-compaction');
      expect(innerText(c.inner)).toContain('p4');
    });
    await converged(a, c);
  });

  it('an entry that arrives after the state was captured is not removed by that compaction', async () => {
    const raw = randomKey();
    const key = await WorkspaceKey.import(ORG, raw);
    const outerA = new Y.Doc();
    const innerA = new Y.Doc();
    const outerB = new Y.Doc();
    const innerB = new Y.Doc();
    const { EnvelopeBridge } = await import('./bridge.js');
    const late: Uint8Array[] = [];
    const a = new EnvelopeBridge({
      outer: outerA,
      inner: innerA,
      key,
      batchMs: 0,
      afterCapture: () => {
        for (const u of late) Y.applyUpdate(outerA, u);
      },
    });
    const b = new EnvelopeBridge({ outer: outerB, inner: innerB, key, batchMs: 0 });
    outerB.on('update', (u: Uint8Array) => late.push(u));
    Y.applyUpdate(outerB, Y.encodeStateAsUpdate(outerA));
    paragraph(innerA, 'early');
    await a.flush();
    Y.applyUpdate(outerB, Y.encodeStateAsUpdate(outerA));
    late.length = 0;
    paragraph(innerB, 'late-arrival');
    await b.flush();
    await a.compact();
    await a.idle();
    const fresh = new EnvelopeBridge({ outer: new Y.Doc(), inner: new Y.Doc(), key, batchMs: 0 });
    Y.applyUpdate(fresh.outer, Y.encodeStateAsUpdate(outerA));
    await fresh.idle();
    expect(innerText(fresh.inner)).toContain('late-arrival');
    expect(innerText(fresh.inner)).toContain('early');
    [a, b, fresh].forEach((x) => x.destroy());
  });

  it('a client that was offline during a compaction reconnects: its work and the compacted work survive', async () => {
    const key = randomKey();
    const a = await client({ key, compaction: policy });
    const b = await client({ key, compaction: policy });
    for (let i = 0; i < 5; i += 1) {
      paragraph(a.inner, `p${i}`);
      await a.bridge.flush();
    }
    await converged(a, b);
    b.goOffline();
    paragraph(b.inner, 'b-offline');
    await b.bridge.flush();
    paragraph(a.inner, 'a-after');
    await a.bridge.flush();
    await a.bridge.compact();
    b.goOnline();
    await vi.waitFor(() => expect(b.provider.isSynced).toBe(true), { timeout: 5000 });
    await converged(a, b);
    expect(innerText(a.inner)).toContain('b-offline');
    expect(innerText(b.inner)).toContain('a-after');
    const c = await client({ key });
    await vi.waitFor(() => expect(innerText(c.inner)).toBe(innerText(a.inner)));
  });

  it('automatic compaction by entry count keeps the array short', async () => {
    const key = randomKey();
    const a = await client({ key, compaction: { maxEntries: 20, maxBytes: 1 << 30 } });
    for (let i = 0; i < 100; i += 1) {
      paragraph(a.inner, `p${i}`);
      await a.bridge.flush();
    }
    expect(a.bridge.array.length).toBeLessThanOrEqual(21);
    expect(a.bridge.stats.compactions).toBeGreaterThan(0);
    const b = await client({ key });
    await converged(a, b);
  });
});

describe('entries that do not decrypt', () => {
  it('are skipped and reported, and never removed by a client that cannot read them', async () => {
    const key = randomKey();
    const other = randomKey();
    const a = await client({ key, compaction: { maxEntries: 1e6, maxBytes: 1 << 30 } });
    const b = await client({ key: other }); // e.g. a client with a stale key
    paragraph(b.inner, 'from-the-other-key');
    await b.bridge.flush();
    // A damaged entry as well.
    const damaged = await sealEntry(
      await WorkspaceKey.import(ORG, key),
      KIND_UPDATE,
      new Uint8Array([0])
    );
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 0xff;
    b.outer.getArray<Uint8Array>(ARRAY_NAME).push([damaged]);
    await vi.waitFor(() => expect(a.undecryptable.length).toBe(2));
    paragraph(a.inner, 'readable');
    await a.bridge.flush();
    await a.bridge.compact();
    const left = a.bridge.array.toArray();
    // Both unreadable entries stay, next to A's snapshot.
    expect(left.length).toBe(3);
    expect(innerText(a.inner)).toBe('<paragraph>readable</paragraph>');
  });
});

describe('a client with no key (locked, or a member with no key share)', () => {
  it('receives only ciphertext and writes nothing', async () => {
    const key = randomKey();
    const a = await client({ key });
    paragraph(a.inner, MARKER);
    await a.bridge.flush();
    const locked = await client({ key: null });
    await vi.waitFor(() => expect(locked.bridge.array.length).toBe(1));
    expect(contains(Y.encodeStateAsUpdate(locked.outer), MARKER)).toBe(false);
    expect(innerText(locked.inner)).toBe('');
    // The editor is read-only in the UI; if a local change slips through, it is not written.
    paragraph(locked.inner, 'must-not-travel');
    await expect(locked.bridge.flush()).resolves.toBeUndefined();
    expect(locked.bridge.stats.localWhileLocked).toBe(1);
    expect(locked.bridge.stats.sealed).toBe(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(a.bridge.array.length).toBe(1);
  });

  it('the server cannot tell a key holder from another member: a keyless member can append junk bytes', async () => {
    const key = randomKey();
    const a = await client({ key });
    // A modified client with no key pushes bytes that look like an entry.
    const raw = await rawWriter();
    raw.getArray<Uint8Array>(ARRAY_NAME).push([new Uint8Array(64).fill(1)]);
    await vi.waitFor(() => expect(a.undecryptable.length).toBe(1));
    expect(srv.refusals).toEqual([]); // the server accepted it: bytes are bytes
  });
});

/** A modified client: a provider on a bare outer doc, no bridge. */
async function rawWriter(): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: srv.url,
    name: pageName('p1'),
    document: doc,
    token: 'user:rw',
  });
  extraProviders.push(provider);
  await vi.waitFor(() => expect(provider.isSynced).toBe(true), { timeout: 5000 });
  return doc;
}

describe('server checks', () => {
  it('refuses a plain Yjs type before it is stored', async () => {
    const key = randomKey();
    const a = await client({ key });
    paragraph(a.inner, 'fine');
    await a.bridge.flush();
    await stored();
    const raw = await rawWriter();
    raw.getText('probe').insert(0, MARKER);
    await vi.waitFor(() => expect(srv.refusals.some((r) => r.startsWith('sync:'))).toBe(true));
    expect(contains(serverDocBytes(), MARKER)).toBe(false);
    expect(contains(await stored(), MARKER)).toBe(false);
  });

  it('refuses a string inside the e2ee array', async () => {
    const raw = await rawWriter();
    raw.getArray<unknown>(ARRAY_NAME).push([MARKER]);
    await vi.waitFor(() => expect(srv.refusals.length).toBe(1));
    expect(srv.refusals[0]).toMatch(/ContentAny/);
    // The refused connection was the only one, so the document may be unloaded already.
    const loaded = srv.server.hocuspocus.documents.get(pageName('p1'));
    if (loaded) expect(contains(Y.encodeStateAsUpdate(loaded), MARKER)).toBe(false);
    expect(contains(srv.stored.get(pageName('p1')) ?? new Uint8Array(), MARKER)).toBe(false);
  });

  it('refuses bytes with an unknown entry version, or too short to hold the tag', async () => {
    const raw = await rawWriter();
    raw.getArray<Uint8Array>(ARRAY_NAME).push([new Uint8Array(64).fill(9)]);
    await vi.waitFor(() => expect(srv.refusals.length).toBe(1));
    expect(srv.refusals[0]).toMatch(/unknown entry version 9/);
    const raw2 = await rawWriter();
    raw2.getArray<Uint8Array>(ARRAY_NAME).push([new Uint8Array([1, 0, 1, 2])]);
    await vi.waitFor(() => expect(srv.refusals.length).toBe(2));
    expect(srv.refusals[1]).toMatch(/too short/);
  });

  it('refuses a nested type inside the e2ee array', async () => {
    const raw = await rawWriter();
    raw.getArray<unknown>(ARRAY_NAME).push([new Y.Map()]);
    await vi.waitFor(() => expect(srv.refusals.length).toBe(1));
    expect(srv.refusals[0]).toMatch(/ContentType/);
  });

  it('refuses an old document name in onAuthenticate with "update-or-reload"', async () => {
    const failed: string[] = [];
    const provider = new HocuspocusProvider({
      url: srv.url,
      name: `${ORG}/p1/lin1`,
      document: new Y.Doc(),
      token: 'user:rw',
      onAuthenticationFailed: ({ reason }) => failed.push(reason),
    });
    extraProviders.push(provider);
    await vi.waitFor(() => expect(failed).toEqual(['update-or-reload']), { timeout: 5000 });
    expect(srv.refusals).toContain('auth:update-or-reload');
  });
});

describe('read-only connection', () => {
  it('a viewer receives entries but its writes are not applied by the server', async () => {
    const key = randomKey();
    const a = await client({ key });
    paragraph(a.inner, 'by-editor');
    await a.bridge.flush();
    const viewer = await client({ key, mode: 'ro' });
    await vi.waitFor(() =>
      expect(innerText(viewer.inner)).toBe('<paragraph>by-editor</paragraph>')
    );
    paragraph(viewer.inner, 'by-viewer');
    await viewer.bridge.flush();
    await new Promise((r) => setTimeout(r, 300));
    expect(a.bridge.array.length).toBe(1);
    expect(innerText(a.inner)).not.toContain('by-viewer');
  });
});

describe('a direct write of Page.yjsState while the document is loaded (phase 24)', () => {
  it('is lost: the loaded document does not reload and its next store overwrites the write', async () => {
    const key = randomKey();
    const a = await client({ key });
    paragraph(a.inner, 'live');
    await a.bridge.flush();
    await stored();
    // A server-side "restore" writes another state into the row while the doc is loaded.
    const other = new Y.Doc();
    other.getArray<Uint8Array>(ARRAY_NAME).push([new Uint8Array(80).fill(7)]);
    const written = Y.encodeStateAsUpdate(other);
    srv.stored.set(pageName('p1'), written);
    paragraph(a.inner, 'after');
    await a.bridge.flush();
    const after = await stored();
    const check = new Y.Doc();
    Y.applyUpdate(check, after);
    expect(check.getArray(ARRAY_NAME).length).toBe(2); // only the live entries
    expect(a.bridge.array.length).toBe(2);
  });
});
