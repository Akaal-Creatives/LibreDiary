/** The shape and size rules of an envelope document, on real Yjs updates. */
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as Y from 'yjs';
import {
  ENTRY_KIND_SNAPSHOT,
  ENTRY_KIND_UPDATE,
  ENTRY_OVERHEAD_BYTES,
  ENTRY_VERSION,
  ENVELOPE_ARRAY,
} from '@librediary/shared/utils';
import { checkSyncMessage, encodeEnvelopeDocument, EnvelopeRefusal } from '../envelope-guard.js';

const STEP_1 = 0;
const STEP_2 = 1;
const UPDATE = 2;
const LIMITS = { entryMaxBytes: 2000, documentMaxBytes: 5000 };
const MARKER = 'READABLE-MARKER';

function entry(length = 100, kind: number = ENTRY_KIND_UPDATE, version = ENTRY_VERSION) {
  const bytes = new Uint8Array(randomBytes(length));
  bytes[0] = version;
  bytes[1] = kind;
  return bytes;
}

/** The update that `change` makes on a document that already has `base`. */
function updateOf(change: (doc: Y.Doc) => void, base?: Y.Doc): Uint8Array {
  const doc = new Y.Doc();
  if (base) Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
  const before = Y.encodeStateVector(doc);
  doc.transact(() => change(doc));
  return Y.encodeStateAsUpdate(doc, before);
}

const entries = (doc: Y.Doc) => doc.getArray<unknown>(ENVELOPE_ARRAY);

function docWith(...list: Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const item of list) entries(doc).push([item]);
  return doc;
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (!(error instanceof EnvelopeRefusal)) throw error;
    // The server logs the error: it must not repeat what a client sent
    expect(error.message).not.toContain(MARKER);
    return error.reason;
  }
  return 'accepted';
}

const check = (doc: Y.Doc, update: Uint8Array, type = UPDATE, limits = LIMITS) =>
  refusal(() => checkSyncMessage(doc, type, update, limits));

describe('the shape of an envelope document', () => {
  it.each([STEP_2, UPDATE])('accepts entries of both kinds in message type %i', (type) => {
    const update = updateOf((doc) =>
      entries(doc).push([entry(), entry(ENTRY_OVERHEAD_BYTES), entry(200, ENTRY_KIND_SNAPSHOT)])
    );
    expect(check(new Y.Doc(), update, type)).toBe('accepted');
  });

  it('accepts an entry between two others, a delete, and a state with deleted entries', () => {
    const base = docWith(entry(), entry(), entry());
    expect(
      check(
        base,
        updateOf((doc) => entries(doc).insert(1, [entry()]), base)
      )
    ).toBe('accepted');
    expect(
      check(
        base,
        updateOf((doc) => entries(doc).delete(0, 2), base)
      )
    ).toBe('accepted');
    entries(base).delete(0, 2);
    expect(check(new Y.Doc(), Y.encodeStateAsUpdate(base), STEP_2)).toBe('accepted');
  });

  it('does not judge step 1, which carries a state vector', () => {
    expect(check(new Y.Doc(), Y.encodeStateVector(docWith(entry())), STEP_1)).toBe('accepted');
  });

  const nested = new Y.Doc();
  entries(nested).push([new Y.Map()]);

  const plainUpdates: [string, () => Uint8Array][] = [
    ['a text of its own', () => updateOf((doc) => doc.getText('probe').insert(0, MARKER))],
    [
      'an editor body',
      () =>
        updateOf((doc) => doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')])),
    ],
    ['bytes in a second root array', () => updateOf((doc) => doc.getArray(MARKER).push([entry()]))],
    [
      'a text in the entry array type',
      () => updateOf((doc) => doc.getText(ENVELOPE_ARRAY).insert(0, MARKER)),
    ],
    ['a string entry', () => updateOf((doc) => entries(doc).push([MARKER]))],
    ['a JSON entry', () => updateOf((doc) => entries(doc).push([{ text: MARKER }]))],
    ['a nested type', () => updateOf((doc) => entries(doc).push([new Y.Map([['k', MARKER]])]))],
    ['an empty nested type', () => updateOf((doc) => entries(doc).push([new Y.Array()]))],
    [
      'an item whose parent is an item',
      () => updateOf((doc) => (entries(doc).get(0) as Y.Map<unknown>).set('k', entry()), nested),
    ],
    [
      'an entry under a map key',
      () => updateOf((doc) => doc.getMap(ENVELOPE_ARRAY).set(MARKER, entry())),
    ],
    [
      'an embed',
      () => updateOf((doc) => doc.getText(ENVELOPE_ARRAY).insertEmbed(0, { image: MARKER })),
    ],
    [
      'a format mark',
      () => updateOf((doc) => doc.getText(ENVELOPE_ARRAY).insertEmbed(0, {}, { bold: MARKER })),
    ],
    ['a subdocument', () => updateOf((doc) => entries(doc).push([new Y.Doc({ guid: MARKER })]))],
    [
      'a deleted map key',
      () => {
        const doc = new Y.Doc({ gc: false });
        doc.getMap(ENVELOPE_ARRAY).set(MARKER, entry());
        doc.getMap(ENVELOPE_ARRAY).delete(MARKER);
        return Y.encodeStateAsUpdate(doc);
      },
    ],
    [
      'a good entry beside a text',
      () =>
        updateOf((doc) => {
          entries(doc).push([entry()]);
          doc.getText('probe').insert(0, MARKER);
        }),
    ],
    ['an unknown entry version', () => updateOf((doc) => entries(doc).push([entry(100, 0, 9)]))],
    ['an unknown entry kind', () => updateOf((doc) => entries(doc).push([entry(100, 7)]))],
    [
      'an entry with no room for the tag',
      () => updateOf((doc) => entries(doc).push([entry(ENTRY_OVERHEAD_BYTES - 1)])),
    ],
    ['no bytes', () => new Uint8Array(0)],
    ['random bytes', () => new Uint8Array(Buffer.from(MARKER))],
    ['an update cut short', () => updateOf((doc) => entries(doc).push([entry()])).slice(0, 60)],
  ];

  it.each(plainUpdates)('refuses %s', (_name, make) => {
    const update = make();
    expect(check(new Y.Doc(), update, STEP_2)).toBe('plain-content-refused');
    expect(check(new Y.Doc(), update, UPDATE)).toBe('plain-content-refused');
    // A viewer too, although nothing it sends is applied
    expect(refusal(() => checkSyncMessage(new Y.Doc(), UPDATE, update, null))).toBe(
      'plain-content-refused'
    );
  });

  it('refuses a message type that it does not know', () => {
    expect(
      check(
        new Y.Doc(),
        updateOf((doc) => entries(doc).push([entry()])),
        3
      )
    ).toBe('plain-content-refused');
  });

  it('refuses plain content that must wait for a struct the server does not have', () => {
    const base = new Y.Doc();
    base.getText('probe').insert(0, 'a');
    const later = updateOf((doc) => doc.getText('probe').insert(1, MARKER), base);
    const server = new Y.Doc();
    // The item names its neighbour only, so nothing in the update names the other root
    expect(check(server, later)).toBe('plain-content-refused');
  });

  it('accepts an entry that must wait, and then refuses the plain item it waits for', () => {
    const base = new Y.Doc();
    base.getArray('other').push([entry()]);
    const waiting = updateOf((doc) => doc.getArray('other').push([entry()]), base);
    const server = new Y.Doc();
    expect(check(server, waiting)).toBe('accepted');
    Y.applyUpdate(server, waiting);
    expect(server.store.pendingStructs).not.toBeNull();
    expect(check(server, Y.encodeStateAsUpdate(base))).toBe('plain-content-refused');
  });
});

describe('the whole document', () => {
  it('returns the bytes of a document with entries only, also an empty one', () => {
    const doc = docWith(entry(), entry());
    expect(encodeEnvelopeDocument(doc)).toEqual(Y.encodeStateAsUpdate(doc));
    expect(refusal(() => encodeEnvelopeDocument(new Y.Doc()))).toBe('accepted');
  });

  it.each([
    ['another root type', (doc: Y.Doc) => doc.getText('probe').insert(0, MARKER)],
    ['another root type with no content', (doc: Y.Doc) => void doc.getText(MARKER)],
    ['a string entry', (doc: Y.Doc) => entries(doc).push([MARKER])],
    [
      'plain structs that wait',
      (doc: Y.Doc) => {
        const base = new Y.Doc();
        base.getText('probe').insert(0, 'a');
        Y.applyUpdate(
          doc,
          updateOf((d) => d.getText('probe').insert(1, MARKER), base)
        );
        expect(doc.store.pendingStructs).not.toBeNull();
      },
    ],
  ])('refuses %s', (_name, change) => {
    const doc = docWith(entry());
    change(doc);
    expect(refusal(() => encodeEnvelopeDocument(doc))).toBe('plain-content-refused');
  });
});

describe('the size limits', () => {
  /** Apply what the check accepts, as Hocuspocus does. */
  function send(doc: Y.Doc, update: Uint8Array): string {
    const result = check(doc, update);
    if (result === 'accepted') Y.applyUpdate(doc, update);
    return result;
  }
  const size = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc).byteLength;
  const append = (doc: Y.Doc, ...list: Uint8Array[]) =>
    updateOf((copy) => entries(copy).push(list), doc);

  /** A document that takes no more entries of 500 bytes. */
  function fullDocument(): Y.Doc {
    const doc = new Y.Doc();
    let count = 0;
    while (send(doc, append(doc, entry(500))) === 'accepted') {
      count += 1;
      if (count > 100) throw new Error('the document is never full');
    }
    return doc;
  }

  it('accepts an entry of the limit and refuses one byte more', () => {
    const { entryMaxBytes } = LIMITS;
    expect(check(new Y.Doc(), append(new Y.Doc(), entry(entryMaxBytes)))).toBe('accepted');
    expect(check(new Y.Doc(), append(new Y.Doc(), entry(entryMaxBytes + 1)))).toBe(
      'entry-too-large'
    );
    // The largest entry counts, not the first
    expect(check(new Y.Doc(), append(new Y.Doc(), entry(), entry(entryMaxBytes + 1)))).toBe(
      'entry-too-large'
    );
  });

  it('fills a document up to its limit and not above it', () => {
    const doc = fullDocument();
    expect(size(doc)).toBeLessThanOrEqual(LIMITS.documentMaxBytes);
    expect(size(doc)).toBeGreaterThan(LIMITS.documentMaxBytes - 700);
    expect(send(doc, append(doc, entry(500)))).toBe('document-full');
  });

  it('always lets a full document be compacted, and takes entries again after that', () => {
    const doc = fullDocument();
    const compaction = updateOf((copy) => {
      const covered = entries(copy).length;
      entries(copy).push([entry(1900, ENTRY_KIND_SNAPSHOT)]);
      entries(copy).delete(0, covered);
    }, doc);
    expect(send(doc, compaction)).toBe('accepted');
    expect(entries(doc).length).toBe(1);
    expect(send(doc, append(doc, entry(500)))).toBe('accepted');
  });

  it('accepts two compactions of a full document that crossed on the way', () => {
    const doc = fullDocument();
    const compaction = () =>
      updateOf((copy) => {
        const covered = entries(copy).length;
        entries(copy).push([entry(1990, ENTRY_KIND_SNAPSHOT)]);
        entries(copy).delete(0, covered);
      }, doc);
    const first = compaction();
    const second = compaction();
    expect(send(doc, first)).toBe('accepted');
    while (send(doc, append(doc, entry(500))) === 'accepted');
    expect(send(doc, second)).toBe('accepted');
    expect(entries(doc).length).toBeGreaterThan(2);
  });

  it('accepts a delete, and the full state of a browser that has nothing new', () => {
    const doc = fullDocument();
    expect(
      send(
        doc,
        updateOf((copy) => entries(copy).delete(0, 1), doc)
      )
    ).toBe('accepted');
    expect(check(doc, Y.encodeStateAsUpdate(doc), STEP_2)).toBe('accepted');
  });

  it('accepts both on a document that is over a limit made smaller', () => {
    const doc = docWith(...Array.from({ length: 20 }, () => entry(1000)));
    expect(send(doc, Y.encodeStateAsUpdate(doc))).toBe('accepted');
    expect(
      send(
        doc,
        updateOf((copy) => entries(copy).delete(0, 1), doc)
      )
    ).toBe('accepted');
    expect(send(doc, append(doc, entry()))).toBe('document-full');
  });

  it('does not take the word snapshot as a way around the limit', () => {
    const doc = fullDocument();
    expect(send(doc, append(doc, entry(1900, ENTRY_KIND_SNAPSHOT)))).toBe('document-full');
    // With a delete it can use the headroom of one entry, and no more
    let count = 0;
    const grow = () =>
      updateOf((copy) => {
        entries(copy).delete(0, 1);
        entries(copy).push([entry(1900, ENTRY_KIND_SNAPSHOT)]);
      }, doc);
    while (send(doc, grow()) === 'accepted') {
      count += 1;
      if (count > 20) throw new Error('the document grows without a limit');
    }
    expect(size(doc)).toBeLessThanOrEqual(LIMITS.documentMaxBytes + LIMITS.entryMaxBytes);
  });

  it('counts entries that wait for a struct that never comes', () => {
    const server = new Y.Doc();
    let result = 'accepted';
    for (let sent = 0; sent < 20 && result === 'accepted'; sent++) {
      const base = docWith(entry());
      result = send(
        server,
        updateOf((copy) => entries(copy).push([entry(1000)]), base)
      );
    }
    expect(entries(server).length).toBe(0);
    expect(result).toBe('document-full');
  });

  it('does not judge the size for a connection that may only read', () => {
    const update = append(new Y.Doc(), entry(LIMITS.entryMaxBytes + 1));
    expect(refusal(() => checkSyncMessage(new Y.Doc(), UPDATE, update, null))).toBe('accepted');
  });
});
