/**
 * Live sync of a workspace with content format 2 over a real websocket: the real route,
 * Hocuspocus, the hooks and the service, with real provider clients that seal what they
 * send. Only the database, the session lookup and the search index are in memory.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';

// The tests ask for the access check themselves
vi.hoisted(() => {
  process.env.COLLAB_ACCESS_RECHECK_SECONDS = '3600';
});

const db = vi.hoisted(() => ({
  pages: new Map<string, Record<string, unknown>>(),
  viewers: new Set<string>(),
  failStore: 0,
  storeAttempts: 0,
  /** A store waits for it, as for a slow database. */
  slowStore: null as Promise<void> | null,
  indexed: 0,
  encryptCalls: [] as string[],
}));

type Row = Record<string, unknown>;

vi.mock('../../../lib/prisma.js', () => {
  /** The part of a Prisma filter that the service uses. */
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === 'OR') return (value as Row[]).some((one) => matches(row, one));
      if (key === 'NOT') return !matches(row, value as Row);
      if (key === 'organization') return matches(row[key] as Row, value as Row);
      if (value instanceof Object && 'not' in value) return row[key] !== value.not;
      if (value instanceof Uint8Array) {
        return row[key] instanceof Uint8Array && Buffer.from(value).equals(row[key]);
      }
      return row[key] === value;
    });
  const find = (where: Row) => [...db.pages.values()].filter((page) => matches(page, where));
  return {
    prisma: {
      page: {
        findFirst: async ({ where }: { where: Row }) => find(where)[0] ?? null,
        count: async ({ where }: { where: Row }) => find(where).length,
        update: async ({ where, data }: { where: { id: string }; data: Row }) =>
          Object.assign(db.pages.get(where.id)!, data),
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          db.storeAttempts += 1;
          await db.slowStore;
          if (db.failStore > 0) {
            db.failStore -= 1;
            throw new Error('database unavailable');
          }
          const rows = find(where);
          rows.forEach((row) => Object.assign(row, data));
          return { count: rows.length };
        },
      },
      organization: { findUnique: async () => ({ isEncrypted: true }) },
      organizationMember: { findUnique: async () => ({ role: 'MEMBER' }) },
      pagePermission: {
        findFirst: async ({ where }: { where: { userId: string } }) =>
          db.viewers.has(where.userId) ? { level: 'VIEW' } : null,
      },
    },
  };
});
vi.mock('../../../services/session.service.js', () => ({ getSessionByToken: async () => null }));
vi.mock('../../search/meilisearch.service.js', () => ({
  indexPage: async () => {
    db.indexed += 1;
  },
}));
vi.mock('../yjs-encrypt.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, (...args: unknown[]) => unknown>>();
  return Object.fromEntries(
    Object.entries(original).map(([name, run]) => [
      name,
      (...args: unknown[]) => {
        db.encryptCalls.push(name);
        return run(...args);
      },
    ])
  );
});

import Fastify, { type FastifyInstance } from 'fastify';
import {
  ENTRY_HEADER_BYTES,
  ENTRY_KIND_SNAPSHOT,
  ENTRY_KIND_UPDATE,
  ENTRY_TAG_BYTES,
  ENTRY_VERSION,
  ENVELOPE_ARRAY,
  envelopeDocumentName,
} from '@librediary/shared/utils';
import websocketPlugin from '../../../plugins/websocket.js';
import collaborationRoutes from '../collaboration.routes.js';
import {
  destroyHocuspocusServer,
  flushLoadedDocument,
  getHocuspocusServer,
} from '../hocuspocus.js';
import { announceToOpenPage, requestAccessRecheck } from '../live-notifier.js';
import { generateWsToken } from '../../../utils/tokens.js';
import { env } from '../../../config/index.js';
import { logger } from '../../../lib/logger.js';

const ORG = 'org-1';
const PAGE = 'page-1';
const LINEAGE = 'lineage-1';
const READABLE_NAME = `${ORG}/${PAGE}/${LINEAGE}`;
const NAME = envelopeDocumentName(ORG, PAGE, LINEAGE, 1);
const MARKER = 'MARKER-only-the-browsers-may-read-this';
const KEY = randomBytes(32);

/** A sealed entry, in the layout of the browsers. */
function seal(bytes: Uint8Array, kind: number = ENTRY_KIND_UPDATE): Uint8Array {
  const header = Buffer.concat([Buffer.from([ENTRY_VERSION, kind]), randomBytes(28)]);
  const cipher = createCipheriv('aes-256-gcm', KEY, header.subarray(18, ENTRY_HEADER_BYTES));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return new Uint8Array(Buffer.concat([header, body, cipher.getAuthTag()]));
}

function open(entry: Uint8Array): string {
  const bytes = Buffer.from(entry);
  const decipher = createDecipheriv('aes-256-gcm', KEY, bytes.subarray(18, ENTRY_HEADER_BYTES));
  decipher.setAuthTag(bytes.subarray(-ENTRY_TAG_BYTES));
  const text = decipher.update(bytes.subarray(ENTRY_HEADER_BYTES, -ENTRY_TAG_BYTES));
  return Buffer.concat([text, decipher.final()]).toString('utf8');
}

const sealText = (text: string) => seal(Buffer.from(text, 'utf8'));
const entriesOf = (doc: Y.Doc) => doc.getArray<Uint8Array>(ENVELOPE_ARRAY);
const texts = (doc: Y.Doc) => entriesOf(doc).toArray().map(open);

let app: FastifyInstance;
let baseUrl: string;
const providers: HocuspocusProvider[] = [];

function connect(userId: string, { name = NAME, doc = new Y.Doc() } = {}) {
  const closes: { code: number; reason: string }[] = [];
  const authFailed: string[] = [];
  const statuses: string[] = [];
  const stateless: string[] = [];
  const counts = { authenticated: 0 };
  const provider = new HocuspocusProvider({
    url: `${baseUrl}/collaboration/${ORG}/${PAGE}`,
    name,
    document: doc,
    token: generateWsToken(userId, env.SESSION_SECRET ?? env.APP_SECRET),
    onClose: ({ event }) => closes.push({ code: event.code, reason: event.reason }),
    onAuthenticationFailed: ({ reason }) => authFailed.push(reason),
    onAuthenticated: () => (counts.authenticated += 1),
    onStatus: ({ status }) => statuses.push(status),
    onStateless: ({ payload }) => stateless.push(payload),
  });
  providers.push(provider);
  return { doc, provider, closes, authFailed, statuses, stateless, counts };
}
type Client = ReturnType<typeof connect>;

const synced = (client: Client) =>
  vi.waitFor(() => expect(client.provider.isSynced).toBe(true), { timeout: 3000 });
const acknowledged = (client: Client) =>
  vi.waitFor(() => expect(client.provider.hasUnsyncedChanges).toBe(false), { timeout: 3000 });
const closedWith = (client: Client, reason: string) =>
  vi.waitFor(() => expect(client.closes).toEqual([{ code: 1000, reason }]), { timeout: 3000 });
const unloaded = () =>
  vi.waitFor(() => expect(getHocuspocusServer().documents.size).toBe(0), { timeout: 5000 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const page = () => db.pages.get(PAGE)!;
const stored = () => (page().yjsState ? Buffer.from(page().yjsState as Uint8Array) : null);
const serverDocument = (name = NAME) => getHocuspocusServer().documents.get(name);

function storedDoc(): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, stored()!);
  return doc;
}

function envelopeState(...list: string[]): Buffer {
  const doc = new Y.Doc();
  entriesOf(doc).push(list.map(sealText));
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

function readableState(text: string): Buffer {
  const doc = new Y.Doc();
  doc.getText('probe').insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

describe('sync of envelope documents', () => {
  async function listen() {
    app = Fastify({ logger: false });
    await app.register(websocketPlugin);
    await app.register(collaborationRoutes, { prefix: '/collaboration' });
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }

  const limits = [env.E2EE_ENTRY_MAX_BYTES, env.E2EE_DOCUMENT_MAX_BYTES] as const;

  beforeAll(listen);
  afterAll(async () => {
    await destroyHocuspocusServer();
    await app.close();
  });

  beforeEach(() => {
    db.pages.clear();
    db.pages.set(PAGE, {
      id: PAGE,
      organizationId: ORG,
      createdById: 'creator',
      title: 'Page',
      trashedAt: null,
      syncState: 'SYNCED',
      yjsLineage: LINEAGE,
      yjsState: null,
      yjsFormat: 1,
      yjsKeyEpoch: 1,
      organization: { contentFormat: 2, keyEpoch: 1 },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.viewers.clear();
    db.failStore = 0;
    db.storeAttempts = 0;
    db.slowStore = null;
    db.indexed = 0;
    db.encryptCalls.length = 0;
  });

  afterEach(async () => {
    [env.E2EE_ENTRY_MAX_BYTES, env.E2EE_DOCUMENT_MAX_BYTES] = limits;
    providers.splice(0).forEach((provider) => provider.destroy());
    await unloaded();
  });

  describe('what the server holds', () => {
    it('relays and stores entries, and no readable text', async () => {
      const alice = connect('alice');
      const bob = connect('bob');
      await synced(alice);
      await synced(bob);

      entriesOf(alice.doc).push([sealText(`${MARKER} alice`)]);
      await vi.waitFor(() => expect(texts(bob.doc)).toEqual([`${MARKER} alice`]));
      entriesOf(bob.doc).push([sealText(`${MARKER} bob`)]);
      await vi.waitFor(() => expect(texts(alice.doc)).toHaveLength(2));

      const live = serverDocument()!;
      expect(Buffer.from(Y.encodeStateAsUpdate(live)).includes(MARKER)).toBe(false);
      expect([...live.share.keys()]).toEqual([ENVELOPE_ARRAY]);

      alice.provider.destroy();
      bob.provider.destroy();
      await unloaded();
      expect(stored()!.includes(MARKER)).toBe(false);
      expect(texts(storedDoc())).toEqual([`${MARKER} alice`, `${MARKER} bob`]);
      expect(page().yjsFormat).toBe(2);
      // No text for the search, and no use of the key of the server
      expect(page()).not.toHaveProperty('plainContent');
      expect(db.indexed).toBe(0);
      expect(db.encryptCalls).toEqual([]);
    });

    it('finds the marker and uses the key of the server for format 1 (control)', async () => {
      page().organization = { contentFormat: 1, keyEpoch: 1 };
      const alice = connect('alice', { name: READABLE_NAME });
      await synced(alice);
      alice.doc.getText('probe').insert(0, MARKER);
      await acknowledged(alice);

      const live = serverDocument(READABLE_NAME)!;
      expect(Buffer.from(Y.encodeStateAsUpdate(live)).includes(MARKER)).toBe(true);
      alice.provider.destroy();
      await unloaded();
      expect(db.encryptCalls).toContain('encryptYjsState');
      expect(page().yjsFormat).toBe(1);
    });

    it('serves the stored entries to the next browser', async () => {
      Object.assign(page(), { yjsState: envelopeState('one', 'two'), yjsFormat: 2 });

      const alice = connect('alice');
      await synced(alice);

      expect(texts(alice.doc)).toEqual(['one', 'two']);
      expect(db.encryptCalls).toEqual([]);
    });

    it('stores an open document at once for another writer of the page', async () => {
      const alice = connect('alice');
      await synced(alice);
      entriesOf(alice.doc).push([sealText(MARKER)]);
      await acknowledged(alice);

      await flushLoadedDocument({
        organizationId: ORG,
        pageId: PAGE,
        lineage: LINEAGE,
        userId: 'alice',
      });

      expect(texts(storedDoc())).toEqual([MARKER]);
      expect(stored()!.includes(MARKER)).toBe(false);
      expect(page()).toMatchObject({ yjsFormat: 2, updatedById: 'alice' });
      expect(db.encryptCalls).toEqual([]);
    });

    it.each([
      ['format 1', 1, READABLE_NAME],
      ['format 2', 2, NAME],
    ])('stores an open document before the shutdown ends: %s', async (_label, format, name) => {
      page().organization = { contentFormat: format, keyEpoch: 1 };
      const alice = connect('alice', { name });
      await synced(alice);
      if (format === 1) alice.doc.getText('probe').insert(0, MARKER);
      else entriesOf(alice.doc).push([sealText(MARKER)]);
      await acknowledged(alice);
      expect(stored()).toBeNull();

      try {
        await destroyHocuspocusServer();

        // The process ends here: what is not stored now is lost
        expect(stored()).not.toBeNull();
        expect(stored()!.includes(MARKER)).toBe(false);
        // The last writer is known, for both names
        expect(page()).toMatchObject({ yjsFormat: format, updatedById: 'alice' });
        if (format === 2) expect(texts(storedDoc())).toEqual([MARKER]);
      } finally {
        alice.provider.destroy();
        await app.close();
        await listen();
      }
    });

    /** Shut the server down while the work runs, and serve the next test from a new one. */
    async function shutDown(check: () => void) {
      try {
        await destroyHocuspocusServer();
        check();
      } finally {
        providers.splice(0).forEach((provider) => provider.destroy());
        await app.close();
        await listen();
      }
    }

    it.each([
      ['format 1', 1, READABLE_NAME],
      ['format 2', 2, NAME],
    ])('does not store an unedited page at the shutdown: %s', async (_label, format, name) => {
      const before = format === 1 ? readableState('text') : envelopeState('text');
      Object.assign(page(), {
        organization: { contentFormat: format, keyEpoch: 1 },
        yjsState: before,
        yjsFormat: format,
        updatedById: 'real-editor',
      });
      await synced(connect('alice', { name }));

      await shutDown(() => {
        expect(db.storeAttempts).toBe(0);
        expect(page().updatedById).toBe('real-editor');
        expect(stored()!.equals(before)).toBe(true);
      });
    });

    it('names the member who made the change at the shutdown, not the last to open', async () => {
      const alice = connect('alice');
      await synced(alice);
      entriesOf(alice.doc).push([sealText('from alice')]);
      await acknowledged(alice);
      await synced(connect('bob'));

      await shutDown(() => {
        expect(texts(storedDoc())).toEqual(['from alice']);
        expect(page().updatedById).toBe('alice');
      });
    });

    it('waits for a store that runs already, and stores the edit that came during it', async () => {
      const alice = connect('alice');
      await synced(alice);
      let finish = () => {};
      db.slowStore = new Promise((resolve) => (finish = resolve));
      entriesOf(alice.doc).push([sealText('first')]);
      await vi.waitFor(() => expect(db.storeAttempts).toBe(1), { timeout: 4000 });
      entriesOf(alice.doc).push([sealText('second')]);
      await acknowledged(alice);
      setTimeout(finish, 50);

      await shutDown(() => {
        expect(texts(storedDoc())).toEqual(['first', 'second']);
        expect(page().updatedById).toBe('alice');
      });
    });

    it('waits for a store that runs already when nothing else changed', async () => {
      const alice = connect('alice');
      await synced(alice);
      let finish = () => {};
      db.slowStore = new Promise((resolve) => (finish = resolve));
      entriesOf(alice.doc).push([sealText('only')]);
      await vi.waitFor(() => expect(db.storeAttempts).toBe(1), { timeout: 4000 });
      setTimeout(finish, 50);

      await shutDown(() => {
        expect(texts(storedDoc())).toEqual(['only']);
        expect(db.storeAttempts).toBe(1);
      });
    });

    it('tries a failed store once more at the shutdown', async () => {
      const alice = connect('alice');
      await synced(alice);
      db.failStore = 1;
      entriesOf(alice.doc).push([sealText('must not be lost')]);
      await acknowledged(alice);

      await shutDown(() => {
        expect(db.storeAttempts).toBe(2);
        expect(texts(storedDoc())).toEqual(['must not be lost']);
        expect(page().updatedById).toBe('alice');
      });
    });

    it('keeps the document and stores it again after a database error', async () => {
      const alice = connect('alice');
      await synced(alice);
      db.failStore = 1;
      entriesOf(alice.doc).push([sealText('must not be lost')]);
      await acknowledged(alice);
      alice.provider.destroy();

      await vi.waitFor(() => expect(stored()).not.toBeNull(), { timeout: 10000 });
      expect(db.storeAttempts).toBe(2);
      expect(texts(storedDoc())).toEqual(['must not be lost']);
    }, 20000);
  });

  describe('which name may sync', () => {
    const cases: [
      string,
      { contentFormat: number; name?: string; fields?: Row; reason: string },
    ][] = [
      [
        'the readable name in a format 2 workspace',
        { contentFormat: 2, name: READABLE_NAME, reason: 'update-or-reload' },
      ],
      [
        'the envelope name in a format 1 workspace',
        { contentFormat: 1, reason: 'update-or-reload' },
      ],
      ['a format that the server does not know', { contentFormat: 3, reason: 'update-or-reload' }],
      [
        'another lineage',
        { contentFormat: 2, fields: { yjsLineage: 'lineage-2' }, reason: 'update-or-reload' },
      ],
      [
        'a page that is not SYNCED',
        { contentFormat: 2, fields: { syncState: 'LEGACY' }, reason: 'page-not-synced' },
      ],
      [
        'a page that still holds a readable state',
        {
          contentFormat: 2,
          fields: { yjsState: readableState(MARKER) },
          reason: 'page-not-synced',
        },
      ],
    ];

    it.each(cases)('refuses %s', async (_label, { contentFormat, name, fields, reason }) => {
      Object.assign(page(), { organization: { contentFormat, keyEpoch: 1 }, ...fields });
      const before = stored();

      const client = connect('alice', { name });

      await vi.waitFor(() => expect(client.authFailed).toEqual([reason]), { timeout: 3000 });
      expect(getHocuspocusServer().documents.size).toBe(0);
      expect(client.provider.isSynced).toBe(false);
      expect(stored()).toEqual(before);
      expect(db.storeAttempts).toBe(0);
    });

    it('opens a page whose state is empty bytes', async () => {
      page().yjsState = Buffer.alloc(0);
      const alice = connect('alice');
      await synced(alice);
      entriesOf(alice.doc).push([sealText('first')]);
      await acknowledged(alice);
      alice.provider.destroy();
      await unloaded();
      expect(page().yjsFormat).toBe(2);
    });

    it('loads nothing on the server for a readable state, whatever asks for it', async () => {
      const state = readableState(MARKER);
      for (const yjsFormat of [1, 2]) {
        Object.assign(page(), { yjsState: state, yjsFormat });
        await expect(getHocuspocusServer().openDirectConnection(NAME)).rejects.toThrow();
      }
      // Bytes that carry the wrong label do not reach a browser either
      const client = connect('alice');
      await vi.waitFor(() => expect(client.authFailed).toEqual(['plain-content-refused']));
      expect(client.doc.getText('probe').toString()).toBe('');
      expect(getHocuspocusServer().documents.size).toBe(0);
      expect(stored()).toEqual(state);
    });
  });

  describe('a refused message', () => {
    it.each([
      ['a text', (doc: Y.Doc) => doc.getText('probe').insert(0, MARKER)],
      [
        'an editor body',
        (doc: Y.Doc) => doc.getXmlFragment('default').insert(0, [new Y.XmlText(MARKER)]),
      ],
      [
        'a string between the entries',
        (doc: Y.Doc) => doc.getArray<unknown>(ENVELOPE_ARRAY).push([MARKER]),
      ],
    ])('applies and stores nothing of %s, and tells the browser why', async (_label, change) => {
      const bob = connect('bob');
      const alice = connect('alice');
      await synced(alice);
      await synced(bob);

      change(alice.doc);

      await closedWith(alice, 'plain-content-refused');
      const live = serverDocument()!;
      expect(Buffer.from(Y.encodeStateAsUpdate(live)).includes(MARKER)).toBe(false);
      expect(live.share.size).toBe(0);
      expect(bob.closes).toEqual([]);
      expect(Buffer.from(Y.encodeStateAsUpdate(bob.doc)).includes(MARKER)).toBe(false);
      alice.provider.destroy();
      bob.provider.destroy();
      await unloaded();
      expect(stored()).toBeNull();
    });

    it('refuses readable content that a browser brings from its own copy', async () => {
      const doc = new Y.Doc();
      doc.getText('probe').insert(0, MARKER);
      const alice = connect('alice', { doc });
      await closedWith(alice, 'plain-content-refused');
      expect(stored()).toBeNull();
    });

    it.each([
      ['bytes that are not an update', [2, 3, 9, 9, 9]],
      ['a message type that does not exist', [7, 2, 0, 0]],
    ])('refuses %s', async (_label, tail) => {
      const alice = connect('alice');
      await synced(alice);
      const name = Buffer.from(alice.provider.effectiveName);
      // [name][message type 0: sync][sync type][length][bytes]
      const frame = Buffer.concat([Buffer.from([name.length]), name, Buffer.from([0, ...tail])]);
      alice.provider.configuration.websocketProvider.send(frame);
      await closedWith(alice, 'plain-content-refused');
    });

    // What the web app builds on: see the close event, and stop
    it('leaves the socket open, and the provider neither signs in again nor sends again', async () => {
      env.E2EE_ENTRY_MAX_BYTES = 1000;
      const alice = connect('alice');
      await synced(alice);
      const statuses = [...alice.statuses];

      entriesOf(alice.doc).push([seal(randomBytes(1000))]);
      await closedWith(alice, 'entry-too-large');
      await pause(1500);

      expect(alice.statuses).toEqual(statuses);
      expect(alice.counts.authenticated).toBe(1);
      expect(alice.closes).toHaveLength(1);
      expect(alice.provider.isSynced).toBe(false);
      // An edit after the close gets no answer: the server has no connection for it
      entriesOf(alice.doc).push([sealText('never answered')]);
      await pause(300);
      expect(alice.closes).toHaveLength(1);
      expect(alice.provider.hasUnsyncedChanges).toBe(true);
      expect(serverDocument()).toBeUndefined();
      alice.provider.destroy();

      // A new connection with the same document sends the entry again, and is refused again
      const again = connect('alice', { doc: alice.doc });
      await closedWith(again, 'entry-too-large');
      expect(stored()).toBeNull();
      again.provider.destroy();

      // Once the browser deleted that entry, the rest goes through
      entriesOf(alice.doc).delete(0, 1);
      const clean = connect('alice', { doc: alice.doc });
      await synced(clean);
      await acknowledged(clean);
      expect(clean.closes).toEqual([]);
      expect(entriesOf(serverDocument()!).length).toBe(1);
    });

    it('refuses an entry for a full document, and lets a compaction through', async () => {
      env.E2EE_ENTRY_MAX_BYTES = 2000;
      env.E2EE_DOCUMENT_MAX_BYTES = 5000;
      const alice = connect('alice');
      await synced(alice);
      for (let sent = 0; sent < 20 && alice.closes.length === 0; sent++) {
        entriesOf(alice.doc).push([seal(randomBytes(900))]);
        await vi.waitFor(() =>
          expect(alice.closes.length > 0 || !alice.provider.hasUnsyncedChanges).toBe(true)
        );
      }
      await closedWith(alice, 'document-full');
      const held = alice.doc;
      alice.provider.destroy();
      await unloaded();
      const before = storedDoc();
      expect(entriesOf(before).length).toBeGreaterThan(2);
      expect(entriesOf(before).length).toBe(entriesOf(held).length - 1);

      // The way out: compact in the browser, then connect
      held.transact(() => {
        const covered = entriesOf(held).length;
        entriesOf(held).push([seal(randomBytes(1500), ENTRY_KIND_SNAPSHOT)]);
        entriesOf(held).delete(0, covered);
      });
      const again = connect('alice', { doc: held });
      await synced(again);
      await acknowledged(again);
      expect(again.closes).toEqual([]);
      expect(entriesOf(serverDocument()!).length).toBe(1);
    });
  });

  it('sends entries to a viewer, and drops what a viewer sends', async () => {
    db.viewers.add('viewer');
    const alice = connect('alice');
    const viewer = connect('viewer');
    await synced(alice);
    await synced(viewer);
    expect(viewer.provider.authorizedScope).toBe('readonly');

    entriesOf(viewer.doc).push([sealText('from the viewer')]);
    entriesOf(alice.doc).push([sealText('from alice')]);
    await vi.waitFor(() => expect(texts(viewer.doc)).toContain('from alice'));

    expect(texts(serverDocument()!)).toEqual(['from alice']);
    expect(viewer.closes).toEqual([]);
    // Readable content closes a viewer as it closes an editor
    viewer.doc.getText('probe').insert(0, MARKER);
    await closedWith(viewer, 'plain-content-refused');
  });

  it('keeps awareness and the messages of the server', async () => {
    const alice = connect('alice');
    const bob = connect('bob');
    await synced(alice);
    await synced(bob);

    alice.provider.setAwarenessField('user', { name: 'Alice' });
    await vi.waitFor(() =>
      expect([...bob.provider.awareness!.getStates().values()]).toContainEqual({
        user: { name: 'Alice' },
      })
    );
    announceToOpenPage({ organizationId: ORG, pageId: PAGE }, { type: 'incoming-copy' });
    await vi.waitFor(() =>
      expect(bob.stateless).toEqual([JSON.stringify({ type: 'incoming-copy' })])
    );
  });

  describe('a change of the format under an open document', () => {
    it.each([
      ['format 1 to 2', 1, 2, READABLE_NAME],
      ['format 2 to 1', 2, 1, NAME],
    ])('closes the connections of the old name: %s', async (_label, from, to, name) => {
      page().organization = { contentFormat: from, keyEpoch: 1 };
      const alice = connect('alice', { name });
      await synced(alice);

      page().organization = { contentFormat: to, keyEpoch: 1 };
      requestAccessRecheck(PAGE);

      await closedWith(alice, 'update-or-reload');
    });

    it('closes the connections of an old key, and lets the page sync under the new one', async () => {
      const alice = connect('alice');
      await synced(alice);
      page().organization = { contentFormat: 2, keyEpoch: 2 };
      requestAccessRecheck(PAGE);
      await closedWith(alice, 'update-or-reload');

      const again = connect('alice', { name: envelopeDocumentName(ORG, PAGE, LINEAGE, 2) });
      await synced(again);
    });

    it.each([
      [
        'the workspace, from 1',
        1,
        READABLE_NAME,
        { organization: { contentFormat: 2, keyEpoch: 1 } },
      ],
      ['the workspace, from 2', 2, NAME, { organization: { contentFormat: 1, keyEpoch: 1 } }],
      ['the workspace, a new key', 2, NAME, { organization: { contentFormat: 2, keyEpoch: 2 } }],
      ['the page, from 1', 1, READABLE_NAME, { yjsFormat: 2 }],
      ['the page, from 2', 2, NAME, { yjsFormat: 1 }],
    ])('stores nothing under the old name: %s', async (_label, from, name, change) => {
      page().organization = { contentFormat: from, keyEpoch: 1 };
      const alice = connect('alice', { name });
      await synced(alice);
      const state = Buffer.from('the state that the change wrote');
      Object.assign(page(), { yjsState: state, ...change });

      if (from === 1) alice.doc.getText('probe').insert(0, 'late');
      else entriesOf(alice.doc).push([sealText('late')]);
      await acknowledged(alice);
      await expect(
        flushLoadedDocument({
          organizationId: ORG,
          pageId: PAGE,
          lineage: LINEAGE,
          userId: 'alice',
        })
      ).rejects.toThrow('PAGE_FLUSH_FAILED');
      alice.provider.destroy();
      await unloaded();

      expect(stored()).toEqual(state);
      // The flush, and the store after the last browser left
      expect(db.storeAttempts).toBe(2);
    });
  });

  describe('readable content that code on the server put in the document', () => {
    it('is not stored, is not tried again, and does not stay in memory', async () => {
      const before = envelopeState('good');
      Object.assign(page(), { yjsState: before, yjsFormat: 2 });
      const alice = connect('alice');
      await synced(alice);
      const errors = vi.spyOn(logger, 'error');

      const direct = await getHocuspocusServer().openDirectConnection(NAME, { userId: 'server' });
      await direct.transact((doc) => doc.getText('probe').insert(0, MARKER));
      await direct.disconnect();

      await closedWith(alice, 'plain-content-refused');
      await unloaded();
      await pause(env.STORE_RETRY_DELAY_MS + 500);
      expect(db.storeAttempts).toBe(0);
      expect(stored()).toEqual(before);
      const logged = errors.mock.calls.filter(([, text]) =>
        String(text).includes('refused to store')
      );
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.length).toBeLessThanOrEqual(2);
      const everything = errors.mock.calls.flat().map((part) => {
        return part instanceof Error ? `${part.message} ${part.stack}` : String(part);
      });
      expect(everything.join('\n')).not.toContain(MARKER);
      errors.mockRestore();
    }, 15000);

    it('makes the flush for another writer fail', async () => {
      const alice = connect('alice');
      await synced(alice);
      serverDocument()!.getText('probe').insert(0, MARKER);

      await expect(
        flushLoadedDocument({
          organizationId: ORG,
          pageId: PAGE,
          lineage: LINEAGE,
          userId: 'alice',
        })
      ).rejects.toThrow('PAGE_FLUSH_FAILED');
      expect(stored()).toBeNull();
    });
  });
});
