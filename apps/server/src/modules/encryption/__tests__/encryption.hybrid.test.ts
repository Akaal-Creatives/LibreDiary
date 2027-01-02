/**
 * Hybrid keys and version 2 key shares: real routes, service and crypto. Prisma is a small
 * in-memory fake, so this runs in CI. tests/integration/hybrid-keys.db.test.ts covers the
 * races, the purge and the migration on PostgreSQL.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import * as e2ee from '@librediary/shared/crypto';
import { E2EE_CLIENT_VERSION } from '@librediary/shared/utils';

type Row = Record<string, unknown>;

const { state, mockPrisma } = vi.hoisted(() => {
  const state = {
    userId: 'owner',
    isEncrypted: true,
    users: [] as Record<string, unknown>[],
    shares: [] as Record<string, unknown>[],
  };
  type Where = Record<string, unknown>;
  const matches = (row: Where, where: Where): boolean =>
    Object.entries(where).every(([field, expected]) => {
      if (field === 'organizationId_userId') return matches(row, expected as Where);
      // Relations: this fake knows only members of its one workspace
      if (field === 'user') return true;
      const actual = row[field] ?? null;
      if (typeof expected !== 'object' || expected === null) return actual === expected;
      const filter = expected as { gt?: number };
      if (filter.gt !== undefined) return (actual as number) > filter.gt;
      throw new Error(`Unsupported filter on ${field}`);
    });
  const table = (rows: () => Where[], key: (row: Where) => unknown) => ({
    findUnique: vi.fn(async ({ where }: { where: Where }) => {
      const row = rows().find((r) => matches(r, where));
      if (!row) return null;
      // PostgreSQL gives null for a column that was not set
      const set = Object.entries(row).filter(([, value]) => value !== undefined);
      return { pqPublicKey: null, previousEncryptedKey: null, ...Object.fromEntries(set) };
    }),
    findMany: vi.fn(async ({ where, omit = {} }: { where: Where; omit?: Record<string, true> }) =>
      rows()
        .filter((r) => matches(r, where))
        .map((r) => Object.fromEntries(Object.entries(r).filter(([name]) => !omit[name])))
    ),
    count: vi.fn(
      async ({ where }: { where: Where }) => rows().filter((r) => matches(r, where)).length
    ),
    create: vi.fn(async ({ data }: { data: Where }) => {
      if (rows().some((r) => key(r) === key(data))) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
      const row = { id: `row-${rows().length}`, ...data, updatedAt: new Date() };
      rows().push({ ...row, createdAt: new Date() });
      return row;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Where }) => {
      const hits = rows().filter((r) => matches(r, where));
      for (const row of hits) Object.assign(row, data);
      return { count: hits.length };
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const kept = rows().filter((r) => !matches(r, where));
      const count = rows().length - kept.length;
      rows().splice(0, rows().length, ...kept);
      return { count };
    }),
  });
  const org = () => ({ id: 'org-1', isEncrypted: state.isEncrypted, encryptionDisabledAt: null });
  const mockPrisma = {
    organization: {
      findFirst: vi.fn(async () => org()),
      findUnique: vi.fn(async () => org()),
      update: vi.fn(async () => org()),
      updateManyAndReturn: vi.fn(async () => {
        if (state.isEncrypted) return [];
        state.isEncrypted = true;
        return [org()];
      }),
    },
    organizationMember: {
      findUnique: vi.fn(
        async ({ where }: { where: { organizationId_userId: { userId: string } } }) => ({
          role: where.organizationId_userId.userId === 'owner' ? 'OWNER' : 'MEMBER',
        })
      ),
      findMany: vi.fn(async () =>
        ['owner', 'member'].map((userId) => ({
          userId,
          user: {
            email: `${userId}@example.com`,
            name: userId,
            encryption: state.users.find((u) => u.userId === userId) ?? null,
          },
        }))
      ),
    },
    userEncryption: table(
      () => state.users,
      (r) => r.userId
    ),
    workspaceKeyShare: table(
      () => state.shares,
      (r) => `${r.organizationId}/${r.userId}`
    ),
    // The lock on the membership of an upgrade
    $queryRaw: vi.fn(async () => [{ id: 'membership', keyEpoch: 1 }]),
    page: { count: vi.fn(async () => 0), updateMany: vi.fn() },
    file: { count: vi.fn(async () => 0) },
    database: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (run: (tx: unknown) => unknown): Promise<unknown> => {
      const saved = { isEncrypted: state.isEncrypted, shares: structuredClone(state.shares) };
      try {
        return await run(mockPrisma);
      } catch (error) {
        Object.assign(state, saved);
        throw error;
      }
    }),
  };
  return { state, mockPrisma };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.user = { id: state.userId, email: 'u@example.com', name: 'U' } as never;
  },
}));
vi.mock('../../../services/email.service.js', () => ({ sendEncryptionChangeOtpEmail: vi.fn() }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../search/meilisearch.service.js', () => ({
  removeOrganizationsFromIndex: vi.fn(),
  INDEX_REMOVAL_TIMEOUT_MS: 10_000,
}));

import { encryptionRoutes } from '../encryption.routes.js';

const ORG = 'org-1';
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const KEY_PARAMS = { memoryLimit: 65536, opsLimit: 3 };
const HASH = 'recovery-hash';

let app: FastifyInstance;
let classical: e2ee.KeyPair;
let hybrid: e2ee.KeyPair;
let masterKey: Uint8Array;
let workspaceKey: Uint8Array;
let wrapped: { pqPublicKey: string; encryptedPqPrivateKey: string };

beforeAll(async () => {
  classical = await e2ee.generateKeyPair();
  hybrid = await e2ee.generateHybridKeyPair();
  masterKey = await e2ee.generateKey();
  workspaceKey = await e2ee.generateKey();
  wrapped = {
    pqPublicKey: b64(hybrid.publicKey),
    encryptedPqPrivateKey: b64(await e2ee.wrapKey(hybrid.privateKey, masterKey)),
  };
});

beforeEach(async () => {
  vi.clearAllMocks();
  state.userId = 'owner';
  state.isEncrypted = true;
  state.users.length = 0;
  state.shares.length = 0;
  app = Fastify();
  await app.register(encryptionRoutes, { prefix: '/encryption' });
  await app.ready();
});

afterEach(() => app.close());

const send = (method: 'GET' | 'POST', path: string, payload?: object) =>
  app.inject({ method, url: `/encryption${path}`, ...(payload && { payload }) });
const post = (path: string, payload: object) => send('POST', path, payload);
const codeOf = (response: { json: () => { error?: { code: string } } }) =>
  response.json().error?.code;

function addUser(userId: string, withHybridKey: boolean): Row {
  const row = {
    userId,
    publicKey: b64(classical.publicKey),
    encryptedPrivateKey: 'wrapped',
    keySalt: 'salt',
    keyParams: KEY_PARAMS,
    recoveryKeyHash: HASH,
    pqPublicKey: withHybridKey ? wrapped.pqPublicKey : null,
    encryptedPqPrivateKey: withHybridKey ? wrapped.encryptedPqPrivateKey : null,
    createdAt: new Date(0),
  };
  state.users.push(row);
  return row;
}

async function version1() {
  const share = await e2ee.encryptForRecipient(
    workspaceKey,
    classical.privateKey,
    classical.publicKey
  );
  return {
    encryptedKey: b64(share.encryptedKey),
    nonce: b64(share.nonce),
    sharedByPublicKey: b64(classical.publicKey),
  };
}
const version2 = (userId: string, publicKey = hybrid.publicKey) =>
  e2ee.wrapKeyForRecipient(workspaceKey, publicKey, { organizationId: ORG, userId });

async function addVersion1Share(userId: string) {
  const share = await version1();
  state.shares.push({
    id: `share-${userId}`,
    organizationId: ORG,
    userId,
    version: 1,
    kemCiphertext: null,
    previousEncryptedKey: null,
    previousNonce: null,
    previousSharedByPublicKey: null,
    updatedAt: new Date(),
    ...share,
  });
  return share;
}

const open = (share: e2ee.StoredKeyShare, userId: string) =>
  e2ee.openKeyShare(
    share,
    { privateKey: classical.privateKey, pqPrivateKey: hybrid.privateKey },
    { organizationId: ORG, userId }
  );

describe('the hybrid key of a user', () => {
  const setupBody = {
    publicKey: 'pk',
    encryptedPrivateKey: 'wrapped',
    keySalt: 'salt',
    keyParams: KEY_PARAMS,
  };

  it('is stored at setup, and status and data show it', async () => {
    expect((await post('/setup', { ...setupBody, ...wrapped })).statusCode).toBe(201);

    const status = (await send('GET', '/status')).json().data;
    expect(status).toMatchObject({
      keyVersion: 2,
      pqPublicKey: wrapped.pqPublicKey,
      minClientVersion: E2EE_CLIENT_VERSION,
    });
    expect(status).not.toHaveProperty('encryptedPqPrivateKey');
    expect((await send('GET', '/data')).json().data).toMatchObject({ keyVersion: 2, ...wrapped });
  });

  it('is not needed at setup', async () => {
    expect((await post('/setup', setupBody)).statusCode).toBe(201);
    expect((await send('GET', '/status')).json().data).toMatchObject({
      keyVersion: 1,
      pqPublicKey: null,
    });
  });

  it('gives the minimum client version before setup too', async () => {
    expect((await send('GET', '/status')).json().data).toEqual({
      isSetUp: false,
      minClientVersion: E2EE_CLIENT_VERSION,
    });
  });

  it.each([
    ['only the public key', { encryptedPqPrivateKey: undefined }],
    ['only the private key', { pqPublicKey: undefined }],
    ['a public key of another size', { pqPublicKey: 'AAAA' }],
    ['an unwrapped private key', { encryptedPqPrivateKey: b64(new Uint8Array(32)) }],
  ])('refuses %s at setup', async (_name, change) => {
    const response = await post('/setup', { ...setupBody, ...wrapped, ...change });
    expect(response.statusCode).toBe(400);
    expect(state.users).toHaveLength(0);
  });

  it('is added once, and never changes the classical key', async () => {
    const user = addUser('owner', false);
    const added = await post('/pq-keys', { ...wrapped, keySalt: 'salt' });
    expect(added.statusCode).toBe(201);
    expect(added.json().data).toEqual({ pqPublicKey: wrapped.pqPublicKey });
    expect(user).toMatchObject({ ...wrapped, publicKey: b64(classical.publicKey) });

    const other = await e2ee.generateHybridKeyPair();
    const second = await post('/pq-keys', {
      ...wrapped,
      pqPublicKey: b64(other.publicKey),
      keySalt: 'salt',
    });
    expect(second.statusCode).toBe(409);
    expect(codeOf(second)).toBe('HYBRID_KEY_EXISTS');
    expect(user.pqPublicKey).toBe(wrapped.pqPublicKey);
  });

  it('is refused under a passphrase that is no longer the current one', async () => {
    const user = addUser('owner', false);
    const response = await post('/pq-keys', { ...wrapped, keySalt: 'older salt' });
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('PASSPHRASE_CHANGED');
    expect(user.pqPublicKey).toBeNull();
  });

  it('is refused for a user with no keys', async () => {
    const response = await post('/pq-keys', { ...wrapped, keySalt: 'salt' });
    expect(response.statusCode).toBe(400);
    expect(codeOf(response)).toBe('ENCRYPTION_NOT_SET_UP');
  });

  it.each([
    ['a public key of another size', { pqPublicKey: b64(new Uint8Array(1215)) }],
    ['a public key that is not base64', { pqPublicKey: '!'.repeat(1624) }],
    ['a private key of another size', { encryptedPqPrivateKey: b64(new Uint8Array(41)) }],
    ['no salt', { keySalt: undefined }],
    ['the classical public key', { publicKey: 'AAAA' }],
  ])('refuses %s', async (_name, change) => {
    const user = addUser('owner', false);
    const response = await post('/pq-keys', { ...wrapped, keySalt: 'salt', ...change });
    expect(response.statusCode).toBe(400);
    expect(codeOf(response)).toBe('VALIDATION_ERROR');
    expect(user.pqPublicKey).toBeNull();
  });
});

describe('recovery with a hybrid key', () => {
  const body = {
    currentRecoveryKeyHash: HASH,
    encryptedPrivateKey: 'rewrapped',
    keySalt: 'new salt',
    keyParams: KEY_PARAMS,
    recoveryEncryptedMasterKey: { version: 1 },
    recoverySalt: 'rs',
    recoveryKeyHash: 'new-hash',
  };
  const rewrapped = b64(new Uint8Array(40).fill(7));

  it('changes both private keys together', async () => {
    const user = addUser('owner', true);
    const response = await post('/recover', { ...body, encryptedPqPrivateKey: rewrapped });
    expect(response.statusCode).toBe(200);
    expect(user).toMatchObject({
      encryptedPrivateKey: 'rewrapped',
      encryptedPqPrivateKey: rewrapped,
      pqPublicKey: wrapped.pqPublicKey,
    });
  });

  it('refuses a client that leaves out the hybrid key, and changes nothing', async () => {
    const before = { ...addUser('owner', true) };
    const response = await post('/recover', body);
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('HYBRID_KEY_REQUIRED');
    expect(state.users[0]).toEqual(before);
  });

  it('refuses a hybrid key that the user does not have', async () => {
    const before = { ...addUser('owner', false) };
    const response = await post('/recover', { ...body, encryptedPqPrivateKey: rewrapped });
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('HYBRID_KEY_NOT_SET_UP');
    expect(state.users[0]).toEqual(before);
  });

  it('refuses when another tab added the hybrid key during the request', async () => {
    const user = addUser('owner', false);
    const read = { ...user };
    mockPrisma.userEncryption.findUnique.mockImplementationOnce(async () => {
      Object.assign(user, wrapped);
      return read;
    });
    const response = await post('/recover', body);
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('HYBRID_KEY_REQUIRED');
    expect(user).toMatchObject({ encryptedPrivateKey: 'wrapped', keySalt: 'salt', ...wrapped });
  });

  it('says nothing about the hybrid key to a caller with a wrong recovery key', async () => {
    addUser('owner', true);
    const response = await post('/recover', { ...body, currentRecoveryKeyHash: 'wrong' });
    expect(response.statusCode).toBe(403);
  });

  it('refuses a hybrid public key, and a wrapped key of another size', async () => {
    addUser('owner', true);
    for (const change of [
      { encryptedPqPrivateKey: rewrapped, pqPublicKey: wrapped.pqPublicKey },
      { encryptedPqPrivateKey: 'AAAA' },
    ]) {
      expect((await post('/recover', { ...body, ...change })).statusCode).toBe(400);
    }
  });
});

describe('the share that an owner makes', () => {
  const grant = (payload: object) =>
    post(`/workspace/${ORG}/key-shares`, { targetUserId: 'member', ...payload });

  it('is version 2 for a member with a hybrid key, who can open it', async () => {
    addUser('owner', false);
    addUser('member', true);
    const response = await grant(await version2('member'));
    expect(response.statusCode).toBe(201);

    state.userId = 'member';
    const share = (await send('GET', `/workspace/${ORG}/key-share`)).json().data;
    expect(share).toMatchObject({ version: 2, nonce: '', sharedByPublicKey: '' });
    expect(share.previousShare).toBeNull();
    expect(await open(share, 'member')).toEqual(workspaceKey);
  });

  it('may not be version 1 for a member with a hybrid key', async () => {
    addUser('owner', true);
    addUser('member', true);
    for (const version of [{}, { version: 1 }]) {
      const response = await grant({ ...(await version1()), ...version });
      expect(response.statusCode).toBe(409);
      expect(codeOf(response)).toBe('KEY_SHARE_VERSION_TOO_OLD');
    }
    expect(state.shares).toHaveLength(0);
  });

  it('is version 1 for a member with no hybrid key', async () => {
    addUser('owner', true);
    addUser('member', false);
    const refused = await grant(await version2('member'));
    expect(refused.statusCode).toBe(409);
    expect(codeOf(refused)).toBe('RECIPIENT_KEY_MISMATCH');
    expect((await grant(await version1())).statusCode).toBe(201);
  });

  it('must be made for the hybrid key that the server has', async () => {
    addUser('owner', true);
    addUser('member', true);
    const other = await e2ee.generateHybridKeyPair();
    const response = await grant(await version2('member', other.publicKey));
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('RECIPIENT_KEY_MISMATCH');
    expect(state.shares).toHaveLength(0);
  });

  it('needs an owner who has keys', async () => {
    addUser('member', true);
    const response = await grant(await version2('member'));
    expect(response.statusCode).toBe(400);
    expect(codeOf(response)).toBe('SENDER_KEY_MISMATCH');
  });

  it.each([
    ['an unknown version', { version: 3 }],
    ['a sealed key of another size', { encryptedKey: b64(new Uint8Array(48)) }],
    ['a KEM ciphertext of another size', { kemCiphertext: b64(new Uint8Array(1088)) }],
    ['a hash of another size', { recipientKeyHash: 'AAAA' }],
    ['no KEM ciphertext', { kemCiphertext: undefined }],
    ['a field of version 1', { nonce: 'n' }],
  ])('is refused with %s', async (_name, change) => {
    addUser('owner', true);
    addUser('member', true);
    const response = await grant({ ...(await version2('member')), ...change });
    expect(response.statusCode).toBe(400);
    expect(codeOf(response)).toBe('VALIDATION_ERROR');
    expect(state.shares).toHaveLength(0);
  });

  it('follows the same rules when it enables encryption', async () => {
    state.isEncrypted = false;
    addUser('owner', true);
    const enable = (payload: object) => post(`/workspace/${ORG}/enable`, payload);

    const old = await enable(await version1());
    expect(old.statusCode).toBe(409);
    expect(codeOf(old)).toBe('KEY_SHARE_VERSION_TOO_OLD');
    expect(state.isEncrypted).toBe(false);

    expect((await enable(await version2('owner'))).statusCode).toBe(200);
    const share = (await send('GET', `/workspace/${ORG}/key-share`)).json().data;
    expect(await open(share, 'owner')).toEqual(workspaceKey);
  });
});

describe('the upgrade of the own share', () => {
  const upgrade = (payload: object) => post(`/workspace/${ORG}/key-share/upgrade`, payload);
  const confirm = (encryptedKey: string) =>
    post(`/workspace/${ORG}/key-share/confirm`, { encryptedKey });
  const ownShare = async () => (await send('GET', `/workspace/${ORG}/key-share`)).json().data;

  const body = async (currentEncryptedKey: string) => ({
    currentEncryptedKey,
    ...(await version2('member')),
  });

  beforeEach(() => {
    state.userId = 'member';
    addUser('owner', true);
    addUser('member', true);
  });

  it('keeps the version 1 share until the member confirms version 2', async () => {
    const old = await addVersion1Share('member');
    const request = await body(old.encryptedKey);
    expect((await upgrade(request)).statusCode).toBe(200);

    const share = await ownShare();
    expect(await open(share, 'member')).toEqual(workspaceKey);
    expect(share.previousShare).toEqual(old);
    // The fallback still opens
    expect(
      await open({ version: 1, kemCiphertext: null, ...share.previousShare }, 'member')
    ).toEqual(workspaceKey);

    expect((await confirm(share.encryptedKey)).statusCode).toBe(200);
    expect((await ownShare()).previousShare).toBeNull();
    expect(JSON.stringify(state.shares)).not.toContain(old.encryptedKey);
    // A retry of the confirmation is not an error
    expect((await confirm(share.encryptedKey)).statusCode).toBe(200);
  });

  it.each([{ version: 1 }, { version: 3 }, { kemCiphertext: 'AAAA' }, { nonce: 'n' }])(
    'refuses a body with %o',
    async (change) => {
      const old = await addVersion1Share('member');
      const response = await upgrade({ ...(await body(old.encryptedKey)), ...change });
      expect(response.statusCode).toBe(400);
      expect(await ownShare()).toMatchObject({ version: 1, ...old });
    }
  );

  it('takes no other user id, and leaves the shares of others alone', async () => {
    const old = await addVersion1Share('member');
    const others = await addVersion1Share('owner');
    const request = await body(old.encryptedKey);
    for (const field of ['userId', 'targetUserId']) {
      expect((await upgrade({ ...request, [field]: 'owner' })).statusCode).toBe(400);
    }
    // The ciphertext of another member's share does not reach that share
    const stolen = await upgrade(await body(others.encryptedKey));
    expect(codeOf(stolen)).toBe('KEY_SHARE_CHANGED');
    expect((await upgrade(request)).statusCode).toBe(200);
    expect(state.shares.find((s) => s.userId === 'owner')).toMatchObject({
      version: 1,
      ...others,
    });
  });

  it('refuses the second of two tabs', async () => {
    const old = await addVersion1Share('member');
    const [first, second] = [await body(old.encryptedKey), await body(old.encryptedKey)];
    expect((await upgrade(first)).statusCode).toBe(200);
    const refused = await upgrade(second);
    expect(refused.statusCode).toBe(409);
    expect(codeOf(refused)).toBe('KEY_SHARE_CHANGED');
    expect((await ownShare()).encryptedKey).toBe(first.encryptedKey);
  });

  it('refuses an upgrade from a share that a new workspace key replaced', async () => {
    const old = await addVersion1Share('member');
    const request = await body(old.encryptedKey);
    state.shares.length = 0;
    const current = await addVersion1Share('member');
    const response = await upgrade(request);
    expect(codeOf(response)).toBe('KEY_SHARE_CHANGED');
    expect(await ownShare()).toMatchObject({ version: 1, ...current });
  });

  it('replaces a version 2 share that did not open, and still keeps version 1', async () => {
    const old = await addVersion1Share('member');
    const damaged = await body(old.encryptedKey);
    await upgrade(damaged);
    const again = await body(damaged.encryptedKey);
    expect((await upgrade(again)).statusCode).toBe(200);
    expect(await ownShare()).toMatchObject({
      version: 2,
      encryptedKey: again.encryptedKey,
      previousShare: old,
    });
    // The first one is no longer there to confirm
    const stale = await confirm(damaged.encryptedKey);
    expect(stale.statusCode).toBe(409);
    expect(codeOf(stale)).toBe('KEY_SHARE_CHANGED');
    expect((await ownShare()).previousShare).toEqual(old);
  });

  it('refuses to replace a confirmed version 2 share', async () => {
    const old = await addVersion1Share('member');
    const first = await body(old.encryptedKey);
    await upgrade(first);
    await confirm(first.encryptedKey);
    const response = await upgrade(await body(first.encryptedKey));
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('KEY_SHARE_ALREADY_UPGRADED');
  });

  it('must be made for the stored hybrid key', async () => {
    const old = await addVersion1Share('member');
    const other = await e2ee.generateHybridKeyPair();
    const { recipientKeyHash } = await version2('member', other.publicKey);
    const response = await upgrade({ ...(await body(old.encryptedKey)), recipientKeyHash });
    expect(codeOf(response)).toBe('RECIPIENT_KEY_MISMATCH');
    expect(await ownShare()).toMatchObject({ version: 1, ...old });
  });

  it('needs a share', async () => {
    const response = await upgrade(await body('AAAA'));
    expect(response.statusCode).toBe(404);
    expect((await confirm(b64(new Uint8Array(60)))).statusCode).toBe(404);
  });

  it('refuses to confirm a version 1 share', async () => {
    await addVersion1Share('member');
    expect((await confirm(b64(new Uint8Array(60)))).statusCode).toBe(409);
  });
});

describe('what others see', () => {
  it('lists the version of each share for an admin, without the kept copy', async () => {
    addUser('owner', true);
    addUser('member', true);
    await addVersion1Share('owner');
    await addVersion1Share('member');
    Object.assign(state.shares[1]!, { version: 2, previousEncryptedKey: 'kept' });

    const response = await send('GET', `/workspace/${ORG}/key-shares`);
    const shares = response.json().data as { userId: string; version: number }[];
    expect(shares.map(({ userId, version }) => [userId, version])).toEqual([
      ['owner', 1],
      ['member', 2],
    ]);
    expect(response.body).not.toContain('previous');
  });

  it('gives the hybrid public key of a pending member', async () => {
    addUser('owner', true);
    addUser('member', true);
    await addVersion1Share('owner');
    const { data } = (await send('GET', `/workspace/${ORG}/pending-members`)).json();
    expect(data).toEqual([
      expect.objectContaining({ userId: 'member', pqPublicKey: wrapped.pqPublicKey }),
    ]);
  });
});

describe('a client that knows only version 1', () => {
  it('gets an error at the unlock when a share is version 2', async () => {
    addUser('owner', true);
    await addVersion1Share('owner');
    expect((await send('GET', '/data')).statusCode).toBe(200);

    Object.assign(state.shares[0]!, { version: 2 });
    for (const path of ['/data', '/data?clientVersion=1']) {
      const response = await send('GET', path);
      expect(response.statusCode).toBe(409);
      expect(codeOf(response)).toBe('CLIENT_TOO_OLD');
      expect(response.body).not.toContain(wrapped.encryptedPqPrivateKey);
    }
    expect((await send('GET', `/data?clientVersion=${E2EE_CLIENT_VERSION}`)).statusCode).toBe(200);
  });

  it.each(['0', '-1', '1.5', 'x', ''])('refuses the client version "%s"', async (version) => {
    addUser('owner', true);
    expect((await send('GET', `/data?clientVersion=${version}`)).statusCode).toBe(400);
  });

  it('never gets a wrong key from the fields that it knows', async () => {
    const share = await version2('owner');
    expect(() =>
      e2ee.decryptFromSender(
        { encryptedKey: unb64(share.encryptedKey), nonce: unb64('') },
        classical.privateKey,
        unb64('')
      )
    ).toThrow();
  });
});
