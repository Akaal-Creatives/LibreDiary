/**
 * LD-25.3 on PostgreSQL: the start of the upgrade to content format 2. Skipped unless
 * UPGRADE_TEST_DATABASE_URL names a test database. It works in its own schema with a test
 * prefix and drops only that.
 *
 *   UPGRADE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test upgrade-start.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.UPGRADE_TEST_DATABASE_URL;
const PREFIX = 't253_';
const SCHEMA = `${PREFIX}start_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const PAGE = 'page-1';
const LINEAGE = 'lineage-1';
const [OWNER, ADMIN, HYBRID, CLASSICAL, NO_SHARE, FORMER] = [
  'u-1-owner',
  'u-2-admin',
  'u-3-hybrid',
  'u-4-classical',
  'u-5-no-share',
  'u-6-former',
] as const;

const b64 = (bytes: number) => randomBytes(bytes).toString('base64');
const publicKeys: Record<string, string> = Object.fromEntries(
  [OWNER, ADMIN, HYBRID, NO_SHARE, FORMER].map((id) => [id, b64(1216)])
);
const shareFor = (userId: string) => ({
  userId,
  encryptedKey: b64(60),
  kemCiphertext: b64(1120),
  recipientKeyHash: createHash('sha256')
    .update(Buffer.from(publicKeys[userId] ?? '', 'base64'))
    .digest('base64'),
});

describe.skipIf(!databaseUrl)('the start of the upgrade on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let config: { E2EE_UPGRADE_ENABLED: boolean };
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push'], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: 'pipe',
    });
    url.searchParams.delete('schema');
    url.searchParams.set('options', `-c search_path=${SCHEMA}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema: SCHEMA }),
    });
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    config = (await import('../../src/config/index.js')).env;
    app = await buildApp();
    await app.ready();
    for (const id of [OWNER, ADMIN, HYBRID, CLASSICAL, NO_SHARE, FORMER]) {
      await db.user.create({ data: { id, email: `${id}@example.com`, emailVerified: true } });
      await db.userEncryption.create({
        data: {
          userId: id,
          publicKey: `classical-${id}`,
          pqPublicKey: publicKeys[id] ?? null,
          encryptedPrivateKey: 'x',
          keySalt: 'x',
          keyParams: {},
        },
      });
      tokens[id] = (await createSession({ userId: id })).token;
    }
  }, 120_000);

  afterAll(async () => {
    const { destroyHocuspocusServer } =
      await import('../../src/modules/collaboration/hocuspocus.js');
    await destroyHocuspocusServer();
    await app?.close();
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(async () => {
    config.E2EE_UPGRADE_ENABLED = true;
    await db.organization.deleteMany();
    await db.organization.create({
      data: { id: ORG, name: 'Org', slug: 'org-1', isEncrypted: true },
    });
    const roles = { [OWNER]: 'OWNER', [ADMIN]: 'ADMIN' } as Record<string, 'OWNER' | 'ADMIN'>;
    for (const userId of [OWNER, ADMIN, HYBRID, CLASSICAL, NO_SHARE]) {
      await db.organizationMember.create({
        data: { organizationId: ORG, userId, role: roles[userId] ?? 'MEMBER' },
      });
    }
    // The share of a person who left stays in the table
    for (const userId of [OWNER, ADMIN, HYBRID, CLASSICAL, FORMER]) {
      await db.workspaceKeyShare.create({
        data: {
          organizationId: ORG,
          userId,
          version: userId === CLASSICAL ? 1 : 2,
          encryptedKey: `old-${userId}`,
          nonce: '',
          sharedByPublicKey: '',
          ...(userId === HYBRID && { previousEncryptedKey: 'kept' }),
        },
      });
    }
  });

  const call = (method: 'GET' | 'POST', path: string, userId: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1/encryption/workspace/${ORG}/${path}`,
      cookies: { session_token: tokens[userId]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });
  const startBody = (changes: object = {}) => ({
    keyEpoch: 1,
    shares: [OWNER, ADMIN, HYBRID].map(shareFor),
    waiting: [CLASSICAL],
    lockedOldKey: b64(61),
    ...changes,
  });
  const start = (userId: string, body: object = startBody()) =>
    call('POST', 'upgrade/start', userId, body);
  const everything = async () => ({
    org: await db.organization.findUniqueOrThrow({ where: { id: ORG } }),
    shares: await db.workspaceKeyShare.findMany({ orderBy: { userId: 'asc' } }),
    retired: await db.retiredKeyShare.findMany({ orderBy: { userId: 'asc' } }),
  });
  async function expectRefused(answer: { statusCode: number; json(): unknown }, code: string) {
    expect(answer.json()).toMatchObject({ success: false, error: { code } });
    expect((await everything()).org).toMatchObject({ keyEpoch: 1, contentFormat: 1 });
  }

  it('tells before the start who needs a share and who has to wait', async () => {
    const answer = await call('GET', 'upgrade', ADMIN);
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    const { data } = answer.json();
    expect(data).toMatchObject({ status: 'not-started', keyEpoch: 1, remaining: null });
    // Not the member without a share, and not the person who left
    expect(
      data.holders.map((h: { userId: string; pqPublicKey: string | null }) => [
        h.userId,
        h.pqPublicKey !== null,
      ])
    ).toEqual([
      [OWNER, true],
      [ADMIN, true],
      [HYBRID, true],
      [CLASSICAL, false],
    ]);
  });

  it('gives the workspace a new number, format 2 and new shares, and keeps the old ones', async () => {
    const before = await everything();
    const body = startBody();
    const answer = await start(OWNER, body);
    expect(answer.statusCode).toBe(201);
    expect(answer.json().data).toEqual({ keyEpoch: 2 });

    const after = await everything();
    expect(after.org).toMatchObject({
      keyEpoch: 2,
      contentFormat: 2,
      contentUpgradedAt: null,
      lockedOldKey: body.lockedOldKey,
    });
    expect(after.org.contentUpgradeStartedAt).not.toBeNull();
    expect(after.shares.map((s) => [s.userId, s.keyEpoch, s.version, s.encryptedKey])).toEqual(
      body.shares.map((s) => [s.userId, 2, 2, s.encryptedKey])
    );
    expect(after.shares.every((s) => s.previousEncryptedKey === null)).toBe(true);
    // Whole, with the kept copy of a member who did not confirm
    // Not the share of the person who left
    const kept = before.shares.filter((share) => share.userId !== FORMER);
    expect(after.retired).toHaveLength(kept.length);
    for (const [at, { id: _i, createdAt: _c, updatedAt: _u, ...old }] of kept.entries()) {
      expect(after.retired[at]).toMatchObject(old);
    }
  });

  it('lets a member open old items with the old share, also one who waits', async () => {
    await start(OWNER);
    const old = await call('GET', 'key-share?keyEpoch=1', CLASSICAL);
    expect(old.json().data).toMatchObject({ encryptedKey: `old-${CLASSICAL}`, keyEpoch: 1 });
    expect((await call('GET', 'key-share', CLASSICAL)).statusCode).toBe(404);
    const pending = (await call('GET', 'pending-members', OWNER)).json().data;
    expect(pending.map((m: { userId: string }) => m.userId).sort()).toEqual([CLASSICAL, NO_SHARE]);
  });

  it('deletes the old share of a member who leaves during the upgrade', async () => {
    await start(OWNER);
    const { removeMember } =
      await import('../../src/modules/organizations/organizations.service.js');
    const member = await db.organizationMember.findFirstOrThrow({ where: { userId: HYBRID } });
    await removeMember(ORG, member.id, OWNER, 'OWNER');
    const left = (await db.retiredKeyShare.findMany()).map((share) => share.userId).sort();
    expect(left).toEqual([OWNER, ADMIN, CLASSICAL].sort());
  });

  it('starts once when two admins start at the same moment', async () => {
    const answers = await Promise.all([start(OWNER), start(ADMIN)]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409]);
    const loser = answers.find((a) => a.statusCode === 409)!;
    expect(loser.json().error.code).toBe('UPGRADE_ALREADY_STARTED');
    const after = await everything();
    expect(after.org.keyEpoch).toBe(2);
    expect(after.retired).toHaveLength(4);
    expect(after.shares).toHaveLength(3);
  });

  it.each<[string, () => object]>([
    ['a holder gets no share', () => ({ shares: [OWNER, ADMIN].map(shareFor) })],
    ['a holder who must wait is not accepted', () => ({ waiting: [] })],
    [
      'a holder is asked to wait for no reason',
      () => ({
        shares: [OWNER, ADMIN].map(shareFor),
        waiting: [CLASSICAL, HYBRID],
      }),
    ],
    [
      'a member without access would get it',
      () => ({
        shares: [OWNER, ADMIN, HYBRID, NO_SHARE].map(shareFor),
      }),
    ],
    [
      'a person who left would get it',
      () => ({
        shares: [OWNER, ADMIN, HYBRID, FORMER].map(shareFor),
      }),
    ],
    [
      'a member is named two times',
      () => ({
        shares: [OWNER, ADMIN, ADMIN].map(shareFor),
      }),
    ],
  ])('changes nothing when %s', async (_name, changes) => {
    const before = await everything();
    const answer = await start(OWNER, startBody(changes()));
    expect(answer.statusCode).toBe(409);
    expect(answer.json().error).toMatchObject({
      code: 'UPGRADE_MEMBERS_CHANGED',
      details: { needShare: [OWNER, ADMIN, HYBRID], mustWait: [CLASSICAL] },
    });
    expect(await everything()).toEqual(before);
  });

  it('changes nothing when a share was made for another key of the member', async () => {
    const before = await everything();
    const wrong = { ...shareFor(HYBRID), recipientKeyHash: shareFor(ADMIN).recipientKeyHash };
    const answer = await start(
      OWNER,
      startBody({ shares: [shareFor(OWNER), shareFor(ADMIN), wrong] })
    );
    expect(answer.json().error.code).toBe('RECIPIENT_KEY_MISMATCH');
    expect(await everything()).toEqual(before);
  });

  it('refuses a starter who does not hold the key', async () => {
    await db.workspaceKeyShare.deleteMany({ where: { userId: ADMIN } });
    const body = startBody({ shares: [OWNER, HYBRID].map(shareFor) });
    await expectRefused(await start(ADMIN, body), 'WORKSPACE_KEY_NOT_HELD');
  });

  it('refuses a browser with another key, a plain workspace and a bad body', async () => {
    await expectRefused(await start(OWNER, startBody({ keyEpoch: 2 })), 'KEY_EPOCH_OUTDATED');
    for (const bad of [
      { lockedOldKey: b64(60) },
      { lockedOldKey: undefined },
      { waiting: undefined },
      { shares: [] },
      { extra: 1 },
    ]) {
      await expectRefused(await start(OWNER, startBody(bad)), 'VALIDATION_ERROR');
    }
    await db.organization.update({ where: { id: ORG }, data: { isEncrypted: false } });
    await expectRefused(await start(OWNER), 'NOT_ENCRYPTED');
    await expectRefused(await call('GET', 'upgrade', OWNER), 'NOT_ENCRYPTED');
  });

  it('is for owners and admins with a session, and only when it is turned on', async () => {
    for (const path of ['upgrade', 'upgrade/start']) {
      const method = path === 'upgrade' ? 'GET' : 'POST';
      const body = method === 'POST' ? startBody() : undefined;
      expect((await call(method, path, HYBRID, body)).statusCode).toBe(403);
      expect((await call(method, path, FORMER, body)).statusCode).toBe(403);
      const withToken = await app.inject({
        method,
        url: `/api/v1/encryption/workspace/${ORG}/${path}`,
        cookies: { session_token: tokens[OWNER]! },
        headers: { authorization: 'Bearer ld_token' },
        ...(body && { payload: body }),
      });
      expect([401, 403]).toContain(withToken.statusCode);
      config.E2EE_UPGRADE_ENABLED = false;
      await expectRefused(await call(method, path, OWNER, body), 'UPGRADE_OFF');
      config.E2EE_UPGRADE_ENABLED = true;
    }
  });

  it('gives no classical share of a key after the first one', async () => {
    await start(OWNER);
    const classical = { encryptedKey: 'a', nonce: 'b', sharedByPublicKey: `classical-${OWNER}` };
    const grant = (body: object) => call('POST', 'key-shares', OWNER, { keyEpoch: 2, ...body });
    const refused = await grant({ targetUserId: CLASSICAL, ...classical });
    expect(refused.json().error.code).toBe('HYBRID_KEY_REQUIRED');
    const { userId, ...share } = shareFor(NO_SHARE);
    expect((await grant({ targetUserId: userId, version: 2, ...share })).statusCode).toBe(201);
  });

  describe('a live page that is open at the start', () => {
    const name = `${ORG}/${PAGE}/${LINEAGE}`;
    const textOf = (state: Uint8Array | null) => {
      const doc = new Y.Doc();
      if (state) Y.applyUpdate(doc, state);
      return doc.getMap('annotations').get('edit');
    };
    const storedText = async () => {
      const { decryptYjsState } = await import('../../src/modules/collaboration/yjs-encrypt.js');
      const page = await db.page.findUniqueOrThrow({ where: { id: PAGE } });
      return page.yjsState && textOf(decryptYjsState(Buffer.from(page.yjsState), ORG));
    };
    const openPage = async () => {
      const { getHocuspocusServer } = await import('../../src/modules/collaboration/hocuspocus.js');
      return getHocuspocusServer().openDirectConnection(name, { userId: OWNER });
    };
    beforeEach(() =>
      db.page.create({
        data: {
          id: PAGE,
          organizationId: ORG,
          createdById: OWNER,
          syncState: 'SYNCED',
          yjsLineage: LINEAGE,
        },
      })
    );

    it('keeps the edits that were only in memory', async () => {
      const connection = await openPage();
      await connection.transact((doc) => void doc.getMap('annotations').set('edit', 'last words'));
      expect((await start(OWNER)).statusCode).toBe(201);
      await connection.disconnect();
      await vi.waitFor(async () => expect(await storedText()).toBe('last words'), 15_000);
    });

    it('cannot be opened under the old name, and takes nothing after it is converted', async () => {
      const { storeDocument, loadDocument } =
        await import('../../src/modules/collaboration/collaboration.service.js');
      const target = {
        organizationId: ORG,
        pageId: PAGE,
        lineage: LINEAGE,
        format: 1 as const,
        keyEpoch: 1,
      };
      await start(OWNER);
      await expect(loadDocument(target)).rejects.toThrow('PAGE_NOT_SYNCED');
      const sealed = Buffer.from([1]);
      await db.page.update({
        where: { id: PAGE },
        data: { yjsState: sealed, yjsFormat: 2, yjsKeyEpoch: 2 },
      });
      expect(await storeDocument(target, Buffer.from([2]), OWNER)).toBe(false);
      await db.page.update({ where: { id: PAGE }, data: { yjsState: null, yjsFormat: 1 } });
      await db.organization.update({ where: { id: ORG }, data: { contentUpgradedAt: new Date() } });
      expect(await storeDocument(target, Buffer.from([2]), OWNER)).toBe(false);
    });
  });
});
