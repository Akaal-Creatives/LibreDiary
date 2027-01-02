/**
 * Live collaboration over a real websocket: real Fastify, the real route,
 * Hocuspocus hooks, service and at-rest encryption, with two real provider
 * clients. Only the database, session lookup and search index are in memory.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';

// The interval check runs every second in this file
vi.hoisted(() => {
  process.env.COLLAB_ACCESS_RECHECK_SECONDS = '1';
});

const db = vi.hoisted(() => ({
  pages: new Map<string, Record<string, unknown>>(),
  members: new Set<string>(),
  grants: [] as { pageId: string; userId: string; level: string; expiresAt: Date | null }[],
  encryptedOrgs: new Set<string>(),
  failLoad: false,
  failStore: 0,
  storeAttempts: 0,
}));

vi.mock('../../../lib/prisma.js', () => {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === 'OR') return (value as (typeof where)[]).some((part) => matches(row, part));
      return key === 'organization'
        ? matches(row[key] as Record<string, unknown>, value as Record<string, unknown>)
        : row[key] === value;
    });
  return {
    prisma: {
      page: {
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, boolean>;
        }) => {
          if (db.failLoad && select?.yjsState) throw new Error('database unavailable');
          return [...db.pages.values()].find((page) => matches(page, where)) ?? null;
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
          Object.assign(db.pages.get(where.id)!, data),
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          if (data.yjsState) {
            db.storeAttempts += 1;
            if (db.failStore > 0) {
              db.failStore -= 1;
              throw new Error('database unavailable');
            }
          }
          const rows = [...db.pages.values()].filter((page) => matches(page, where));
          rows.forEach((row) => Object.assign(row, data));
          return { count: rows.length };
        },
      },
      organization: {
        findUnique: async ({ where }: { where: { id: string } }) => ({
          isEncrypted: db.encryptedOrgs.has(where.id),
        }),
      },
      organizationMember: {
        findUnique: async ({
          where,
        }: {
          where: { organizationId_userId: { organizationId: string; userId: string } };
        }) => {
          const { organizationId, userId } = where.organizationId_userId;
          return db.members.has(`${organizationId}:${userId}`) ? { role: 'MEMBER' } : null;
        },
      },
      pagePermission: {
        // The query of canEditPage: an unexpired VIEW grant on a page of another
        findFirst: async ({ where }: { where: { pageId: { in: string[] }; userId: string } }) =>
          db.grants.find(
            (grant) =>
              where.pageId.in.includes(grant.pageId) &&
              grant.userId === where.userId &&
              grant.level === 'VIEW' &&
              db.pages.get(grant.pageId)?.createdById !== where.userId &&
              (grant.expiresAt === null || grant.expiresAt > new Date())
          ) ?? null,
      },
    },
  };
});
vi.mock('../../../services/session.service.js', () => ({
  getSessionByToken: async () => null,
}));
vi.mock('../../search/meilisearch.service.js', () => ({ indexPage: async () => {} }));

import Fastify, { type FastifyInstance } from 'fastify';
import websocketPlugin from '../../../plugins/websocket.js';
import collaborationRoutes from '../collaboration.routes.js';
import { destroyHocuspocusServer, getHocuspocusServer } from '../hocuspocus.js';
import { decryptYjsState, isEncryptedYjsState } from '../yjs-encrypt.js';
import { generateWsToken } from '../../../utils/tokens.js';
import { env } from '../../../config/index.js';
import { logger } from '../../../lib/logger.js';
import { requestAccessRecheck, announceToOpenPage } from '../live-notifier.js';

const ORG = 'org-1';
const PAGE = 'page-1';
const LINEAGE = 'lineage-1';
/** The path of the socket, and the two-part name that older web apps send. */
const SOCKET_PATH = `${ORG}/${PAGE}`;
const DOC = `${SOCKET_PATH}/${LINEAGE}`;

let app: FastifyInstance;
let baseUrl: string;
const providers: HocuspocusProvider[] = [];

interface Client {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  text: Y.Text;
  scope: () => string | undefined;
  authFailed: () => boolean;
  reason: () => string;
}

function connect(userId: string, options: { name?: string; doc?: Y.Doc; token?: string } = {}) {
  const name = options.name ?? DOC;
  const doc = options.doc ?? new Y.Doc();
  let authFailed = false;
  let reason = '';
  const provider = new HocuspocusProvider({
    // The path is deliberately fixed: the server must authorise the document
    // named in the messages, not the one in the URL.
    url: `${baseUrl}/collaboration/${SOCKET_PATH}`,
    name,
    document: doc,
    token: options.token ?? generateWsToken(userId, env.SESSION_SECRET ?? env.APP_SECRET),
    onAuthenticationFailed: (data) => {
      authFailed = true;
      reason = data.reason;
    },
  });
  providers.push(provider);
  return {
    doc,
    provider,
    text: doc.getText('probe'),
    scope: () => provider.authorizedScope,
    authFailed: () => authFailed,
    reason: () => reason,
  } satisfies Client;
}

const synced = (client: Client) =>
  vi.waitFor(() => expect(client.provider.isSynced).toBe(true), { timeout: 3000 });
const reads = (client: Client, expected: string) =>
  vi.waitFor(() => expect(client.text.toString()).toBe(expected), { timeout: 3000 });
const unloaded = () =>
  vi.waitFor(() => expect(getHocuspocusServer().documents.size).toBe(0), { timeout: 5000 });

function storedBytes(): Buffer | null {
  const state = db.pages.get(PAGE)!.yjsState as Uint8Array | null;
  return state ? Buffer.from(state) : null;
}

function storedText(bytes: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bytes);
  return doc.getText('probe').toString();
}

function stateWith(text: string): Buffer {
  const doc = new Y.Doc();
  doc.getText('probe').insert(0, text);
  // A paragraph, so onLoadDocument treats the state as content
  doc.getXmlFragment('default').insert(0, [new Y.XmlElement('horizontalRule')]);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

describe('collaboration over a real websocket', () => {
  async function listen() {
    app = Fastify({ logger: false });
    await app.register(websocketPlugin);
    await app.register(collaborationRoutes, { prefix: '/collaboration' });
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }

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
      organization: { contentFormat: 1 },
      htmlContent: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.members = new Set(['creator', 'alice', 'bob', 'viewer'].map((id) => `${ORG}:${id}`));
    db.grants = [{ pageId: PAGE, userId: 'viewer', level: 'VIEW', expiresAt: null }];
    db.encryptedOrgs.clear();
    db.failLoad = false;
    db.failStore = 0;
    db.storeAttempts = 0;
  });

  afterEach(async () => {
    providers.splice(0).forEach((provider) => provider.destroy());
    await unloaded();
  });

  it('syncs edits both ways between two users and stores them', async () => {
    const alice = connect('alice');
    const bob = connect('bob');
    await synced(alice);
    await synced(bob);

    alice.text.insert(0, 'from alice');
    await reads(bob, 'from alice');
    bob.text.insert(bob.text.length, ' and bob');
    await reads(alice, 'from alice and bob');

    alice.provider.destroy();
    bob.provider.destroy();
    await unloaded();
    expect(storedText(storedBytes()!)).toBe('from alice and bob');
  });

  it('forwards awareness, so remote carets have data', async () => {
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
  });

  it('releases the connection when the socket closes', async () => {
    const alice = connect('alice');
    await synced(alice);
    expect(getHocuspocusServer().getConnectionsCount()).toBe(1);

    alice.provider.destroy();

    await vi.waitFor(() => expect(getHocuspocusServer().getConnectionsCount()).toBe(0));
  });

  it.each([
    ['an invalid token', 'alice', { token: 'not-a-token' }],
    ['a user outside the workspace', 'stranger', {}],
    ['a document under another workspace', 'alice', { name: `org-2/${PAGE}/${LINEAGE}` }],
    ['a page that does not exist', 'alice', { name: `${ORG}/missing/${LINEAGE}` }],
  ])('refuses %s and sends no content', async (_label, userId, options) => {
    db.pages.get(PAGE)!.yjsState = stateWith('secret');

    const client = connect(userId, options);

    await vi.waitFor(() => expect(client.authFailed()).toBe(true), { timeout: 3000 });
    client.text.insert(0, 'intruder');
    expect(client.text.toString()).toBe('intruder');
    expect(client.provider.isSynced).toBe(false);
    expect(storedText(storedBytes()!)).toBe('secret');
  });

  it('lets a view-only user read but not write', async () => {
    const alice = connect('alice');
    const viewer = connect('viewer');
    await synced(alice);
    await synced(viewer);
    expect(viewer.scope()).toBe('readonly');
    expect(alice.scope()).toBe('read-write');

    alice.text.insert(0, 'shared');
    await reads(viewer, 'shared');
    viewer.text.insert(0, 'VIEWER ');
    // A later edit that arrives proves the viewer's update was processed first
    viewer.provider.setAwarenessField('user', { name: 'Viewer' });
    await vi.waitFor(() => expect(alice.provider.awareness!.getStates().size).toBe(2));
    alice.text.insert(alice.text.length, '!');
    await vi.waitFor(() => expect(viewer.text.toString()).toContain('!'));

    expect(alice.text.toString()).toBe('shared!');
    alice.provider.destroy();
    viewer.provider.destroy();
    await unloaded();
    expect(storedText(storedBytes()!)).toBe('shared!');
  });

  it('refuses what a view-only user brings from a local copy', async () => {
    const alice = connect('alice');
    await synced(alice);
    const local = new Y.Doc();
    local.getText('probe').insert(0, 'offline edit by viewer');

    const viewer = connect('viewer', { doc: local });
    await vi.waitFor(() => expect(viewer.scope()).toBe('readonly'));
    await vi.waitFor(() => expect(viewer.provider.hasUnsyncedChanges).toBe(true));
    alice.text.insert(0, 'ok');
    await vi.waitFor(() => expect(viewer.text.toString()).toContain('ok'));

    expect(alice.text.toString()).toBe('ok');
  });

  it.each([
    ['the creator with a view grant', 'creator', 'VIEW', null],
    ['a user with an expired view grant', 'bob', 'VIEW', new Date(0)],
    ['a user with an edit grant', 'bob', 'EDIT', null],
  ])('lets %s write', async (_label, userId, level, expiresAt) => {
    db.grants = [{ pageId: PAGE, userId, level, expiresAt }];

    const client = connect(userId);
    await synced(client);

    expect(client.scope()).toBe('read-write');
  });

  it('encrypts the stored state of an encrypted workspace and loads it back', async () => {
    db.encryptedOrgs.add(ORG);
    const alice = connect('alice');
    await synced(alice);
    alice.text.insert(0, 'private');
    alice.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('horizontalRule')]);
    await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
    alice.provider.destroy();
    await unloaded();

    const bytes = storedBytes()!;
    expect(isEncryptedYjsState(bytes)).toBe(true);
    expect(storedText(decryptYjsState(bytes, ORG))).toBe('private');
    expect(db.pages.get(PAGE)!.plainContent).toBeUndefined();

    const bob = connect('bob');
    await reads(bob, 'private');
  });

  it('merges a client with an empty doc without losing stored content', async () => {
    db.pages.get(PAGE)!.yjsState = stateWith('keep me');

    const alice = connect('alice');
    await reads(alice, 'keep me');
    alice.provider.destroy();
    await unloaded();

    expect(storedText(storedBytes()!)).toBe('keep me');
  });

  it.each([
    ['the database read fails', () => (db.failLoad = true), () => stateWith('keep me')],
    [
      'the state cannot be decrypted',
      () => {},
      () => Buffer.concat([Buffer.from('LDYE'), Buffer.from([1]), Buffer.alloc(60)]),
    ],
  ])('serves no document and stores nothing when %s', async (_label, breakLoad, state) => {
    const original = state();
    db.pages.get(PAGE)!.yjsState = original;
    breakLoad();

    const alice = connect('alice');
    await vi.waitFor(() => expect(alice.authFailed()).toBe(true), { timeout: 3000 });
    alice.text.insert(0, 'would replace the page');
    alice.provider.destroy();
    await unloaded();

    expect(storedBytes()!.equals(original)).toBe(true);
    expect(getHocuspocusServer().documents.size).toBe(0);
  });

  const htmlOf = () => db.pages.get(PAGE)!.htmlContent;

  /** The page keeps a frozen state and a later saved text, as pages from main do. */
  function frozenPage(fields: Record<string, unknown>) {
    const frozen = stateWith('frozen older text');
    Object.assign(db.pages.get(PAGE)!, {
      yjsState: frozen,
      htmlContent: '<p>SAVED newer text</p>',
      ...fields,
    });
    return frozen;
  }

  function expectUntouched(frozen: Buffer) {
    expect(storedBytes()).toEqual(frozen);
    expect(htmlOf()).toBe('<p>SAVED newer text</p>');
    expect(db.pages.get(PAGE)!.plainContent).toBeUndefined();
  }

  async function expectRefused(client: Client, reason: string) {
    await vi.waitFor(() => expect(client.authFailed()).toBe(true), { timeout: 3000 });
    expect(client.reason()).toBe(reason);
    expect(getHocuspocusServer().documents.size).toBe(0);
    expect(client.text.toString()).toBe('');
    expect(client.doc.getXmlFragment('default').length).toBe(0);
  }

  describe.each([
    ['a plain workspace', false],
    ['an encrypted workspace', true],
  ])('sync gate in %s', (_label, encrypted) => {
    beforeEach(() => {
      if (encrypted) db.encryptedOrgs.add(ORG);
    });

    it.each(['LEGACY', 'NEEDS_CHOICE'])(
      'refuses a %s page under every document name, before any load',
      async (syncState) => {
        const frozen = frozenPage({ syncState });
        await expectRefused(connect('alice'), 'page-not-synced');
        expectUntouched(frozen);
      }
    );

    it.each([
      ['another lineage', `${SOCKET_PATH}/lineage-0`, LINEAGE],
      ['any name while the page has no lineage', DOC, null],
    ])('refuses %s for a SYNCED page', async (_case, name, yjsLineage) => {
      const frozen = frozenPage({ yjsLineage });
      await expectRefused(connect('alice', { name }), 'update-or-reload');
      expectUntouched(frozen);
    });
  });

  // Released web apps send two parts and replace the page with an error on any
  // answer. They got none before this change
  it.each(['LEGACY', 'SYNCED'])(
    'never answers the two-part name of an older web app, for a %s page',
    async (syncState) => {
      const frozen = frozenPage({ syncState });
      const authenticate = vi.spyOn(getHocuspocusServer(), 'hooks');
      const client = connect('alice', { name: SOCKET_PATH });
      let received = 0;
      let sent = 0;
      client.provider.on('message', () => received++);
      client.provider.on('outgoingMessage', () => sent++);

      await vi.waitFor(() => expect(sent).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(received).toBe(0);
      expect(authenticate).not.toHaveBeenCalled();
      expect(client.authFailed()).toBe(false);
      expect(client.provider.isSynced).toBe(false);
      expect(getHocuspocusServer().documents.size).toBe(0);
      expectUntouched(frozen);
      authenticate.mockRestore();
    }
  );

  describe('origin of the upgrade request', () => {
    /** The status of a refused upgrade, or 101 when the socket opens. */
    function upgrade(headers: Record<string, string>): Promise<number> {
      return new Promise((resolve, reject) => {
        const request = httpRequest(
          `${baseUrl.replace('ws', 'http')}/collaboration/${SOCKET_PATH}`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              ...headers,
            },
          }
        );
        request.on('upgrade', (_response, socket) => {
          socket.destroy();
          resolve(101);
        });
        request.on('response', (response) => resolve(response.statusCode!));
        request.on('error', reject);
        request.end();
      });
    }

    it.each([
      ['no Origin (not a browser)', {}],
      ['an allowed web origin', { Origin: 'http://localhost:5173' }],
      ['the origin of APP_URL', { Origin: 'http://localhost:3000' }],
      [
        'the host that was asked, behind a TLS proxy',
        { Origin: 'https://diary.example.com', Host: 'diary.example.com' },
      ],
    ])('accepts %s', async (_case, headers) => {
      await expect(upgrade(headers)).resolves.toBe(101);
    });

    it.each([
      ['another site', { Origin: 'https://evil.example' }],
      ['a sibling subdomain', { Origin: 'https://evil.example.com', Host: 'diary.example.com' }],
      ['another port of an allowed host', { Origin: 'http://localhost:9999' }],
      ['an opaque origin', { Origin: 'null' }],
    ])('refuses %s', async (_case, headers) => {
      await expect(upgrade(headers)).resolves.toBe(403);
    });
  });

  it('checks the page state again when a server-side connection loads it', async () => {
    const frozen = frozenPage({ syncState: 'LEGACY' });
    for (const name of [DOC, SOCKET_PATH]) {
      await expect(getHocuspocusServer().openDirectConnection(name)).rejects.toThrow();
    }
    expect(getHocuspocusServer().documents.size).toBe(0);
    expectUntouched(frozen);
  });

  it.each([
    ['leaves SYNCED', { syncState: 'NEEDS_CHOICE' }],
    ['gets another lineage', { yjsLineage: 'lineage-2' }],
  ])('stores nothing once an open page %s', async (_label, change) => {
    const alice = connect('alice');
    await synced(alice);
    const frozen = frozenPage(change);

    alice.text.insert(0, 'typed after the change');
    await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
    alice.provider.destroy();
    await unloaded();

    expectUntouched(frozen);
  });

  it('stores nothing in the shutdown flush of a page that left SYNCED', async () => {
    const alice = connect('alice');
    await synced(alice);
    alice.text.insert(0, 'not yet stored');
    await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
    const frozen = frozenPage({ syncState: 'LEGACY' });

    const server = getHocuspocusServer();
    await destroyHocuspocusServer();
    // The flush is debounced: wait until the document is gone, so the store ran
    await vi.waitFor(() => expect(server.documents.size).toBe(0), { timeout: 5000 });

    expectUntouched(frozen);
    // The route holds the destroyed instance: serve the next tests from a new one
    await app.close();
    await listen();
  });

  it('never writes the saved text of a SYNCED page', async () => {
    db.pages.get(PAGE)!.htmlContent = '<p>SAVED newer text</p>';
    const alice = connect('alice');
    await synced(alice);
    alice.text.insert(0, 'from alice');
    await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
    alice.provider.destroy();
    await unloaded();

    expect(storedText(storedBytes()!)).toBe('from alice');
    expect(htmlOf()).toBe('<p>SAVED newer text</p>');
  });

  // LD-26.1 regression: a local copy made on main shares no history with the stored one
  it('does not duplicate the body of a local copy made on main', async () => {
    const body = () => {
      const doc = new Y.Doc();
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('Quarterly plan body.')]);
      doc.getXmlFragment('default').insert(0, [paragraph]);
      return doc;
    };
    db.pages.get(PAGE)!.yjsState = Buffer.from(Y.encodeStateAsUpdate(body()));
    const local = body();

    const client = connect('alice', { doc: local, name: SOCKET_PATH });
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(local.getXmlFragment('default').length).toBe(1);
    client.provider.destroy();
    await unloaded();
    const stored = new Y.Doc();
    Y.applyUpdate(stored, storedBytes()!);
    expect(stored.getXmlFragment('default').length).toBe(1);
  });

  // LD-31.2 finding: a failed store used to unload the document and drop its edits
  it('keeps the open document in memory when the store fails, and stores it later', async () => {
    const alice = connect('alice');
    await synced(alice);
    db.failStore = 2;
    alice.text.insert(0, 'must not be lost');
    await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
    alice.provider.destroy();

    // The first store fails after the last member left: the document must stay
    await vi.waitFor(() => expect(db.storeAttempts).toBeGreaterThanOrEqual(1), { timeout: 5000 });
    // Time for an unload that the guards do not stop: it runs right after the failed store
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(getHocuspocusServer().documents.size).toBe(1);
    expect(storedBytes()).toBeNull();
    // The second try fails too, and the document is still there for the third
    await vi.waitFor(() => expect(db.storeAttempts).toBeGreaterThanOrEqual(2), { timeout: 8000 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(getHocuspocusServer().documents.size).toBe(1);
    expect(storedBytes()).toBeNull();

    // The database works again: a retry stores the text, then the document unloads
    await vi.waitFor(() => expect(storedBytes()).not.toBeNull(), { timeout: 20000 });
    expect(storedText(storedBytes()!)).toBe('must not be lost');
    await unloaded();
  }, 40000);

  it('stops the retries after the set number of failures, says so loudly, and keeps the document', async () => {
    const saved = [
      env.STORE_RETRY_DELAY_MS,
      env.STORE_RETRY_MAX_DELAY_MS,
      env.STORE_RETRY_MAX_ATTEMPTS,
    ];
    env.STORE_RETRY_DELAY_MS = 20;
    env.STORE_RETRY_MAX_DELAY_MS = 40;
    env.STORE_RETRY_MAX_ATTEMPTS = 3;
    const loud = vi.spyOn(logger, 'error');
    try {
      const alice = connect('alice');
      await synced(alice);
      db.failStore = 1000;
      alice.text.insert(0, 'must not be lost');
      await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
      alice.provider.destroy();

      // The first try, and then three retries
      await vi.waitFor(() => expect(db.storeAttempts).toBe(4), { timeout: 5000 });
      await vi.waitFor(() =>
        expect(loud.mock.calls.some((call) => String(call[0]).includes('gave up retrying'))).toBe(
          true
        )
      );
      // No more tries, and the changes are still in memory
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(db.storeAttempts).toBe(4);
      expect(getHocuspocusServer().documents.size).toBe(1);

      // The database works again, and the next change stores everything
      db.failStore = 0;
      const again = connect('alice');
      await synced(again);
      again.text.insert(again.text.length, '!');
      await vi.waitFor(() => expect(storedBytes()).not.toBeNull(), { timeout: 10000 });
      expect(storedText(storedBytes()!)).toContain('must not be lost');
    } finally {
      loud.mockRestore();
      [env.STORE_RETRY_DELAY_MS, env.STORE_RETRY_MAX_DELAY_MS, env.STORE_RETRY_MAX_ATTEMPTS] =
        saved as [number, number, number];
    }
  }, 30000);

  // LD-31.2 finding: a message over 1 MiB closed the socket
  it('accepts a sync message of 2 MiB', async () => {
    const alice = connect('alice');
    const bob = connect('bob');
    await synced(alice);
    await synced(bob);
    const big = 'x'.repeat(2 * 1024 * 1024);

    alice.text.insert(0, big);

    await vi.waitFor(() => expect(bob.text.length).toBe(big.length), { timeout: 10000 });
    expect(alice.provider.isSynced).toBe(true);
  }, 20000);

  describe('a permission change on an open connection', () => {
    it('stops the writes of a member who lost the right to edit', async () => {
      const alice = connect('alice');
      const bob = connect('bob');
      await synced(alice);
      await synced(bob);
      bob.text.insert(0, 'before');
      await reads(alice, 'before');

      db.grants.push({ pageId: PAGE, userId: 'bob', level: 'VIEW', expiresAt: null });
      requestAccessRecheck(PAGE);
      await vi.waitFor(() => {
        const connections = [...getHocuspocusServer().documents.values()].flatMap((document) =>
          document.getConnections()
        );
        expect(connections.some((connection) => connection.readOnly)).toBe(true);
      });

      bob.text.insert(bob.text.length, ' AFTER');
      alice.text.insert(alice.text.length, '!');
      await vi.waitFor(() => expect(bob.text.toString()).toContain('!'));
      alice.provider.destroy();
      bob.provider.destroy();
      await unloaded();
      expect(storedText(storedBytes()!)).toBe('before!');
    });

    it('closes the connection of a member who left the workspace', async () => {
      const alice = connect('alice');
      const bob = connect('bob');
      await synced(alice);
      await synced(bob);

      db.members.delete(`${ORG}:bob`);
      requestAccessRecheck(null);

      await vi.waitFor(() => expect(getHocuspocusServer().getConnectionsCount()).toBe(1));
      alice.text.insert(0, 'only alice');
      await vi.waitFor(() => expect(alice.provider.hasUnsyncedChanges).toBe(false));
    });

    it('closes every connection when the page is trashed', async () => {
      const alice = connect('alice');
      await synced(alice);

      db.pages.get(PAGE)!.trashedAt = new Date();
      requestAccessRecheck(PAGE);

      await vi.waitFor(() => expect(getHocuspocusServer().getConnectionsCount()).toBe(0));
    });

    it('checks again on its own interval, with no request', async () => {
      const alice = connect('alice');
      await synced(alice);
      db.members.delete(`${ORG}:alice`);

      await vi.waitFor(() => expect(getHocuspocusServer().getConnectionsCount()).toBe(0), {
        timeout: 8000,
      });
    }, 15000);
  });

  it('tells the browsers of an open page that an incoming copy waits', async () => {
    const alice = connect('alice');
    await synced(alice);
    const messages: string[] = [];
    alice.provider.on('stateless', ({ payload }: { payload: string }) => messages.push(payload));

    announceToOpenPage({ organizationId: ORG, pageId: PAGE }, { type: 'incoming-copy' });
    // A page that is not open: nothing happens, and nothing throws
    announceToOpenPage({ organizationId: ORG, pageId: 'closed' }, { type: 'incoming-copy' });

    await vi.waitFor(() => expect(messages).toEqual([JSON.stringify({ type: 'incoming-copy' })]));
  });
});
