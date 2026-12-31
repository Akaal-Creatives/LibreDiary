/**
 * Hybrid key shares (LD-21.2) on PostgreSQL with real crypto: migration 015, a member who
 * upgrades, races between tabs, recovery, a kept key, the purge and member removal. Skipped
 * unless ADOPTION_TEST_DATABASE_URL names a test database. It works in its own schema with
 * a test prefix and drops only that.
 *
 *   ADOPTION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test hybrid-keys.db
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import * as e2ee from '@librediary/shared/crypto';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.ADOPTION_TEST_DATABASE_URL;
const PREFIX = 't21h_';
const SCHEMA = `${PREFIX}hybrid_${process.pid}`;
const DAY = 24 * 60 * 60 * 1000;
const KEY_PARAMS = { memoryLimit: 65536, opsLimit: 3 };

const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

interface OwnShare extends e2ee.StoredKeyShare {
  previousShare: { encryptedKey: string; nonce: string; sharedByPublicKey: string } | null;
}

/** A member with a browser: what the web app holds in memory after an unlock. */
interface Member {
  id: string;
  token: string;
  masterKey: Uint8Array;
  keySalt: string;
  classical: e2ee.KeyPair;
  pqPrivateKey: Uint8Array | null;
}

describe.skipIf(!databaseUrl)('hybrid key shares on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let counter = 0;

  const send = (member: Member, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      cookies: { session_token: member.token, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });
  const post = (member: Member, url: string, payload: object = {}) =>
    send(member, 'POST', `/encryption${url}`, payload);

  /** A member who set up keys before this release: no hybrid key. */
  async function newMember(name: string): Promise<Member> {
    const id = `u-${name}-${++counter}`;
    await db.user.create({
      data: { id, email: `${id}@example.com`, name: id, emailVerified: true },
    });
    const { createSession } = await import('../../src/services/session.service.js');
    const member: Member = {
      id,
      token: (await createSession({ userId: id })).token,
      // The passphrase step has its own tests: a random master key is enough here
      masterKey: await e2ee.generateKey(),
      keySalt: `salt-${id}`,
      classical: await e2ee.generateKeyPair(),
      pqPrivateKey: null,
    };
    const setup = await post(member, '/setup', {
      publicKey: b64(member.classical.publicKey),
      encryptedPrivateKey: b64(await e2ee.wrapKey(member.classical.privateKey, member.masterKey)),
      keySalt: member.keySalt,
      keyParams: KEY_PARAMS,
      recoveryEncryptedMasterKey: { version: 1 },
      recoverySalt: 'rs',
      recoveryKeyHash: `hash-${id}`,
    });
    expect(setup.statusCode).toBe(201);
    return member;
  }

  async function hybridKeyBody(member: Member) {
    const pair = await e2ee.generateHybridKeyPair();
    return {
      pair,
      body: {
        pqPublicKey: b64(pair.publicKey),
        encryptedPqPrivateKey: b64(await e2ee.wrapKey(pair.privateKey, member.masterKey)),
        keySalt: member.keySalt,
      },
    };
  }

  async function readData(member: Member) {
    const response = await send(member, 'GET', '/encryption/data?clientVersion=2');
    expect(response.statusCode).toBe(200);
    return response.json().data as Record<string, string>;
  }

  /** Steps 1 and 2 of the client: add a hybrid key, then use the one that the server has. */
  async function addHybridKey(member: Member) {
    const { body } = await hybridKeyBody(member);
    const response = await post(member, '/pq-keys', body);
    expect([201, 409]).toContain(response.statusCode);
    const data = await readData(member);
    member.pqPrivateKey = await e2ee.unwrapKey(
      unb64(data.encryptedPqPrivateKey!),
      member.masterKey
    );
    return data.pqPublicKey!;
  }

  async function version1(member: Member, key: Uint8Array) {
    const { publicKey, privateKey } = member.classical;
    const share = await e2ee.encryptForRecipient(key, privateKey, publicKey);
    return {
      encryptedKey: b64(share.encryptedKey),
      nonce: b64(share.nonce),
      sharedByPublicKey: b64(publicKey),
    };
  }

  async function newOrg(owner: Member, name: string) {
    const id = `${name}-${++counter}`;
    await db.organization.create({ data: { id, name: id, slug: id } });
    await join(id, owner, 'OWNER');
    return id;
  }
  const join = (organizationId: string, member: Member, role: 'OWNER' | 'ADMIN' | 'MEMBER') =>
    db.organizationMember.create({ data: { organizationId, userId: member.id, role } });

  async function encryptedOrg(owner: Member, name: string) {
    const id = await newOrg(owner, name);
    const key = await e2ee.generateKey();
    const share = owner.pqPrivateKey
      ? await e2ee.wrapKeyForRecipient(key, unb64((await readData(owner)).pqPublicKey!), {
          organizationId: id,
          userId: owner.id,
        })
      : await version1(owner, key);
    expect((await post(owner, `/workspace/${id}/enable`, share)).statusCode).toBe(200);
    return { id, key };
  }

  async function ownShare(member: Member, orgId: string): Promise<OwnShare | null> {
    const response = await send(member, 'GET', `/encryption/workspace/${orgId}/key-share`);
    return response.statusCode === 200 ? response.json().data : null;
  }

  async function heldKey(member: Member, orgId: string): Promise<Uint8Array | null> {
    const share = await ownShare(member, orgId);
    return (
      share &&
      e2ee.openKeyShare(
        share,
        { privateKey: member.classical.privateKey, pqPrivateKey: member.pqPrivateKey },
        { organizationId: orgId, userId: member.id }
      )
    );
  }

  /** Step 3 of the client: open the old share, wrap the same key again. */
  async function upgradeBody(member: Member, orgId: string, pqPublicKey: string) {
    const share = await ownShare(member, orgId);
    const key = await heldKey(member, orgId);
    const wrapped = await e2ee.wrapKeyForRecipient(key!, unb64(pqPublicKey), {
      organizationId: orgId,
      userId: member.id,
    });
    return { currentEncryptedKey: share!.encryptedKey, ...wrapped };
  }

  const upgrade = (member: Member, orgId: string, body: object) =>
    post(member, `/workspace/${orgId}/key-share/upgrade`, body);

  async function upgraded(member: Member, orgId: string) {
    const pqPublicKey = await addHybridKey(member);
    const body = await upgradeBody(member, orgId, pqPublicKey);
    expect((await upgrade(member, orgId, body)).statusCode).toBe(200);
    return body;
  }

  const shareRow = (orgId: string, member: Member) =>
    db.workspaceKeyShare.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: member.id } },
    });

  const addFile = (orgId: string, member: Member) =>
    db.file.create({
      data: {
        organizationId: orgId,
        name: 'a.pdf',
        originalName: 'a.pdf',
        mimeType: 'application/pdf',
        size: 1,
        storageType: 'LOCAL',
        storagePath: `${orgId}/a.pdf`,
        uploadedById: member.id,
        encrypted: true,
      },
    });

  async function disable(owner: Member, orgId: string) {
    await db.encryptionChangeRequest.create({
      data: {
        organizationId: orgId,
        requestedById: owner.id,
        type: 'DISABLE',
        status: 'VERIFIED',
        verificationCodeHash: 'x',
        verificationExpiresAt: new Date(Date.now() + DAY),
      },
    });
    expect((await post(owner, `/workspace/${orgId}/disable`)).statusCode).toBe(200);
  }

  async function purge(orgId: string) {
    await db.organization.update({
      where: { id: orgId },
      data: { encryptionDisabledAt: new Date(Date.now() - 8 * DAY) },
    });
    const { purgeEncryptedData } =
      await import('../../src/modules/encryption/encryption.service.js');
    expect(await purgeEncryptedData(orgId)).toBe(true);
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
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
    vi.stubEnv('RATE_LIMIT_E2EE_REKEY_ATTEMPTS', '100');
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    app = await buildApp();
    await app.ready();
    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`SET search_path TO "${SCHEMA}"`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    await sql?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sql?.end();
    vi.unstubAllEnvs();
  });

  it('migrates an older database, keeps its rows as version 1, and can run again', async () => {
    const columns = async () =>
      (
        await sql.query(
          `SELECT table_name, column_name, data_type, is_nullable, column_default
           FROM information_schema.columns
           WHERE table_schema = $1 AND table_name IN ('UserEncryption', 'WorkspaceKeyShare')
           ORDER BY table_name, column_name`,
          [SCHEMA]
        )
      ).rows;
    const fromSchema = await columns();

    const owner = await newMember('old');
    const { id, key } = await encryptedOrg(owner, 'old');
    await sql.query(
      `ALTER TABLE "UserEncryption" DROP COLUMN "pqPublicKey", DROP COLUMN "encryptedPqPrivateKey"`
    );
    await sql.query(
      `ALTER TABLE "WorkspaceKeyShare" DROP COLUMN "version", DROP COLUMN "kemCiphertext",
       DROP COLUMN "previousEncryptedKey", DROP COLUMN "previousNonce",
       DROP COLUMN "previousSharedByPublicKey"`
    );
    const migration = readFileSync(
      new URL('../../prisma/migrations/015_hybrid_key_shares.sql', import.meta.url),
      'utf8'
    );
    await sql.query(migration);
    await sql.query(migration);

    // The file and schema.prisma give the same columns
    expect(await columns()).toEqual(fromSchema);
    expect(await ownShare(owner, id)).toMatchObject({ version: 1, kemCiphertext: null });
    expect(await heldKey(owner, id)).toEqual(key);
  });

  it('moves a member from version 1 to version 2 with access at each step', async () => {
    const owner = await newMember('owner');
    const { id, key } = await encryptedOrg(owner, 'steps');
    expect(await heldKey(owner, id)).toEqual(key);

    const pqPublicKey = await addHybridKey(owner);
    expect(await heldKey(owner, id)).toEqual(key);

    const body = await upgradeBody(owner, id, pqPublicKey);
    expect((await upgrade(owner, id, body)).statusCode).toBe(200);
    const share = await ownShare(owner, id);
    expect(share).toMatchObject({ version: 2, nonce: '', sharedByPublicKey: '' });
    expect(await heldKey(owner, id)).toEqual(key);

    // Until the confirmation, the old share still gives the key
    const old = share!.previousShare!;
    expect(
      e2ee.decryptFromSender(
        { encryptedKey: unb64(old.encryptedKey), nonce: unb64(old.nonce) },
        owner.classical.privateKey,
        unb64(old.sharedByPublicKey)
      )
    ).toEqual(key);

    const confirmed = await post(owner, `/workspace/${id}/key-share/confirm`, {
      encryptedKey: body.encryptedKey,
    });
    expect(confirmed.statusCode).toBe(200);
    expect(await shareRow(id, owner)).toMatchObject({
      version: 2,
      previousEncryptedKey: null,
      previousNonce: null,
      previousSharedByPublicKey: null,
    });
    expect(await heldKey(owner, id)).toEqual(key);
  });

  it('leaves one key and one share when two tabs upgrade at once', async () => {
    const owner = await newMember('tabs');
    const { id, key } = await encryptedOrg(owner, 'tabs');
    const old = (await ownShare(owner, id))!.encryptedKey;

    const tabs = await Promise.all([hybridKeyBody(owner), hybridKeyBody(owner)]);
    const added = await Promise.all(tabs.map(({ body }) => post(owner, '/pq-keys', body)));
    expect(added.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
    const winner = tabs[added.findIndex(({ statusCode }) => statusCode === 201)]!;
    const data = await readData(owner);
    expect(data.pqPublicKey).toBe(winner.body.pqPublicKey);

    // The tab that lost its key pair cannot make a share for it
    const loser = tabs.find((tab) => tab !== winner)!;
    const wrong = await upgrade(owner, id, await upgradeBody(owner, id, loser.body.pqPublicKey));
    expect(wrong.json().error.code).toBe('RECIPIENT_KEY_MISMATCH');

    owner.pqPrivateKey = winner.pair.privateKey;
    const bodies = [
      await upgradeBody(owner, id, data.pqPublicKey!),
      await upgradeBody(owner, id, data.pqPublicKey!),
    ];
    const answers = await Promise.all(bodies.map((body) => upgrade(owner, id, body)));
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.statusCode === 409)!.json().error.code).toBe('KEY_SHARE_CHANGED');

    expect(await db.workspaceKeyShare.count({ where: { organizationId: id } })).toBe(1);
    expect((await ownShare(owner, id))!.previousShare!.encryptedKey).toBe(old);
    expect(await heldKey(owner, id)).toEqual(key);
  });

  it('gives a hybrid member a version 2 share, and leaves a classical member on version 1', async () => {
    const owner = await newMember('grant');
    const hybrid = await newMember('hybrid');
    const classical = await newMember('classical');
    await addHybridKey(owner);
    const { id, key } = await encryptedOrg(owner, 'grant');
    expect((await shareRow(id, owner))!.version).toBe(2);
    for (const member of [hybrid, classical]) await join(id, member, 'MEMBER');
    const pqPublicKey = await addHybridKey(hybrid);

    const pending = (await send(owner, 'GET', `/encryption/workspace/${id}/pending-members`)).json()
      .data as { userId: string; pqPublicKey: string | null }[];
    expect(new Map(pending.map((m) => [m.userId, m.pqPublicKey]))).toEqual(
      new Map([
        [hybrid.id, pqPublicKey],
        [classical.id, null],
      ])
    );

    const grant = (target: Member, share: object) =>
      post(owner, `/workspace/${id}/key-shares`, { targetUserId: target.id, ...share });
    const old = await grant(hybrid, await version1(owner, key));
    expect(old.json().error.code).toBe('KEY_SHARE_VERSION_TOO_OLD');
    const share = await e2ee.wrapKeyForRecipient(key, unb64(pqPublicKey), {
      organizationId: id,
      userId: hybrid.id,
    });
    expect((await grant(hybrid, share)).statusCode).toBe(201);
    const box = await e2ee.encryptForRecipient(
      key,
      owner.classical.privateKey,
      classical.classical.publicKey
    );
    const granted = await grant(classical, {
      encryptedKey: b64(box.encryptedKey),
      nonce: b64(box.nonce),
      sharedByPublicKey: b64(owner.classical.publicKey),
    });
    expect(granted.statusCode).toBe(201);
    expect(await heldKey(hybrid, id)).toEqual(key);
    expect(await heldKey(classical, id)).toEqual(key);

    // An admin sees who still has version 1. Nobody else does
    const list = await send(owner, 'GET', `/encryption/workspace/${id}/key-shares`);
    const versions = new Map(
      list.json().data.map((s: { userId: string; version: number }) => [s.userId, s.version])
    );
    expect(versions).toEqual(
      new Map([
        [owner.id, 2],
        [hybrid.id, 2],
        [classical.id, 1],
      ])
    );
    expect(list.body).not.toContain('previous');
    const refused = await send(classical, 'GET', `/encryption/workspace/${id}/key-shares`);
    expect(refused.statusCode).toBe(403);
  });

  it('stops an old client at the unlock only when a share is version 2', async () => {
    const owner = await newMember('client');
    const { id } = await encryptedOrg(owner, 'client');
    await addHybridKey(owner);
    expect((await send(owner, 'GET', '/encryption/data')).statusCode).toBe(200);
    await upgraded(owner, id);
    const response = await send(owner, 'GET', '/encryption/data');
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('CLIENT_TOO_OLD');
  });

  describe('recovery', () => {
    /** What the browser sends after it opened the master key with the recovery key. */
    async function recoverBody(member: Member) {
      const newKey = await e2ee.generateKey();
      return {
        newKey,
        body: {
          currentRecoveryKeyHash: `hash-${member.id}`,
          encryptedPrivateKey: b64(await e2ee.wrapKey(member.classical.privateKey, newKey)),
          ...(member.pqPrivateKey && {
            encryptedPqPrivateKey: b64(await e2ee.wrapKey(member.pqPrivateKey, newKey)),
          }),
          keySalt: `new-${member.keySalt}`,
          keyParams: KEY_PARAMS,
          recoveryEncryptedMasterKey: { version: 1 },
          recoverySalt: 'rs2',
          recoveryKeyHash: `hash2-${member.id}`,
        },
      };
    }

    it('wraps both keys again, and the version 2 share opens with the new passphrase', async () => {
      const owner = await newMember('recover');
      const { id, key } = await encryptedOrg(owner, 'recover');
      await upgraded(owner, id);

      const { newKey, body } = await recoverBody(owner);
      const { encryptedPqPrivateKey: _left, ...without } = body;
      const before = await readData(owner);
      const refused = await post(owner, '/recover', without);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('HYBRID_KEY_REQUIRED');
      expect(await readData(owner)).toEqual(before);

      expect((await post(owner, '/recover', body)).statusCode).toBe(200);
      const data = await readData(owner);
      expect(data.pqPublicKey).toBe(before.pqPublicKey);
      owner.pqPrivateKey = await e2ee.unwrapKey(unb64(data.encryptedPqPrivateKey!), newKey);
      expect(await heldKey(owner, id)).toEqual(key);
    });

    it('works before the upgrade, and the upgrade works after it', async () => {
      const owner = await newMember('before');
      const { id, key } = await encryptedOrg(owner, 'before');
      const { newKey, body } = await recoverBody(owner);
      expect((await post(owner, '/recover', body)).statusCode).toBe(200);

      // A tab from before the recovery holds the old master key
      const stale = await post(owner, '/pq-keys', (await hybridKeyBody(owner)).body);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('PASSPHRASE_CHANGED');

      Object.assign(owner, { masterKey: newKey, keySalt: body.keySalt });
      await upgraded(owner, id);
      expect(await heldKey(owner, id)).toEqual(key);
    });

    it('never leaves a hybrid key under the old passphrase when both run at once', async () => {
      for (let round = 0; round < 5; round++) {
        const owner = await newMember('race');
        const { newKey, body } = await recoverBody(owner);
        const hybrid = (await hybridKeyBody(owner)).body;
        const answers = await Promise.all([
          post(owner, '/recover', body),
          post(owner, '/pq-keys', hybrid),
        ]);
        expect(answers.map(({ statusCode }) => statusCode).filter((s) => s < 300)).toHaveLength(1);

        const data = await readData(owner);
        const current = data.keySalt === body.keySalt ? newKey : owner.masterKey;
        await e2ee.unwrapKey(unb64(data.encryptedPrivateKey!), current);
        if (data.encryptedPqPrivateKey) {
          await e2ee.unwrapKey(unb64(data.encryptedPqPrivateKey), current);
        }
      }
    });
  });

  describe('after encryption stops', () => {
    it('opens with version 2 after the purge, upgrades then too, and enables again', async () => {
      const owner = await newMember('kept');
      const late = await newMember('late');
      const { id, key } = await encryptedOrg(owner, 'kept');
      await join(id, late, 'ADMIN');
      const box = await e2ee.encryptForRecipient(
        key,
        owner.classical.privateKey,
        late.classical.publicKey
      );
      await post(owner, `/workspace/${id}/key-shares`, {
        targetUserId: late.id,
        encryptedKey: b64(box.encryptedKey),
        nonce: b64(box.nonce),
        sharedByPublicKey: b64(owner.classical.publicKey),
      });
      await addFile(id, owner);
      await upgraded(owner, id);
      await disable(owner, id);
      await purge(id);
      expect(await heldKey(owner, id)).toEqual(key);

      // The kept key of a member who comes back only now
      await upgraded(late, id);
      expect(await heldKey(late, id)).toEqual(key);

      const pqPublicKey = (await readData(owner)).pqPublicKey!;
      const fresh = await e2ee.wrapKeyForRecipient(await e2ee.generateKey(), unb64(pqPublicKey), {
        organizationId: id,
        userId: owner.id,
      });
      const refused = await post(owner, `/workspace/${id}/enable`, fresh);
      expect(refused.json().error.code).toBe('WORKSPACE_KEY_EXISTS');
      const again = await post(owner, `/workspace/${id}/enable`, { reuseKey: true });
      expect(again.statusCode).toBe(200);
      expect(await heldKey(owner, id)).toEqual(key);
      expect(await heldKey(late, id)).toEqual(key);
    });

    it('purges the kept copy with the share when no file needs the key', async () => {
      const owner = await newMember('purge');
      const { id } = await encryptedOrg(owner, 'purge');
      await upgraded(owner, id);
      expect((await shareRow(id, owner))!.previousEncryptedKey).not.toBeNull();
      await disable(owner, id);
      await purge(id);
      expect(await shareRow(id, owner)).toBeNull();
    });

    it('leaves no kept copy of the old key when the workspace gets a new one', async () => {
      const owner = await newMember('change');
      const { id } = await encryptedOrg(owner, 'change');
      const stale = await upgraded(owner, id);
      await db.organization.update({ where: { id }, data: { isEncrypted: false } });

      const key = await e2ee.generateKey();
      const share = await e2ee.wrapKeyForRecipient(
        key,
        unb64((await readData(owner)).pqPublicKey!),
        { organizationId: id, userId: owner.id }
      );
      expect((await post(owner, `/workspace/${id}/enable`, share)).statusCode).toBe(200);
      expect((await ownShare(owner, id))!.previousShare).toBeNull();
      expect(await heldKey(owner, id)).toEqual(key);

      // A tab with the old key cannot put it back
      const late = await upgrade(owner, id, stale);
      expect(late.statusCode).toBe(409);
      expect(await heldKey(owner, id)).toEqual(key);
    });
  });

  /** A workspace with a member who has a version 1 share. */
  async function orgWithMember(name: string) {
    const owner = await newMember(`${name}-boss`);
    const member = await newMember(name);
    const { id, key } = await encryptedOrg(owner, name);
    const { id: membershipId } = await join(id, member, 'MEMBER');
    const box = await e2ee.encryptForRecipient(
      key,
      owner.classical.privateKey,
      member.classical.publicKey
    );
    const granted = await post(owner, `/workspace/${id}/key-shares`, {
      targetUserId: member.id,
      encryptedKey: b64(box.encryptedKey),
      nonce: b64(box.nonce),
      sharedByPublicKey: b64(owner.classical.publicKey),
    });
    expect(granted.statusCode).toBe(201);
    return { owner, member, id, membershipId };
  }

  const remove = (owner: Member, id: string, membershipId: string) =>
    send(owner, 'DELETE', `/organizations/${id}/members/${membershipId}`);

  describe('an upgrade and a removal at the same time', () => {
    const lockWaits = async () =>
      (
        await db.$queryRaw<{ count: bigint }[]>`
          SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )[0]!.count;

    it.each(['touched the share', 'did not touch the share'])(
      'leaves no copy when the removal that is not committed %s',
      async (how) => {
        const { member, id, membershipId } = await orgWithMember('wait');
        const body = await upgradeBody(member, id, await addHybridKey(member));

        await sql.query('BEGIN');
        let answer: Awaited<ReturnType<typeof upgrade>>;
        try {
          await sql.query(`DELETE FROM "OrganizationMember" WHERE id = $1`, [membershipId]);
          if (how === 'touched the share') {
            await sql.query(
              `UPDATE "WorkspaceKeyShare" SET "previousEncryptedKey" = NULL
               WHERE "organizationId" = $1 AND "userId" = $2`,
              [id, member.id]
            );
          }
          let answered = false;
          const pending = upgrade(member, id, body).then((response) => {
            answered = true;
            return response;
          });
          await vi.waitFor(async () => expect(answered || (await lockWaits()) > 0n).toBe(true), {
            timeout: 4_000,
          });
          await sql.query('COMMIT');
          answer = await pending;
        } catch (error) {
          await sql.query('ROLLBACK');
          throw error;
        }

        expect(await shareRow(id, member)).toMatchObject({
          version: 1,
          previousEncryptedKey: null,
        });
        expect(answer.statusCode).toBe(409);
        expect(answer.json().error.code).toBe('KEY_SHARE_CHANGED');
      }
    );

    it.each(['removal', 'leave', 'account deletion'])(
      'ends with no copy and no deadlock in a race with %s',
      async (how) => {
        const { permanentlyDeleteUser } =
          await import('../../src/modules/gdpr/account-deletion.service.js');
        for (let round = 0; round < 8; round++) {
          const { owner, member, id, membershipId } = await orgWithMember('race');
          const pqPublicKey = await addHybridKey(member);
          const bodies = await Promise.all([1, 2].map(() => upgradeBody(member, id, pqPublicKey)));
          const end = async () => {
            if (how === 'account deletion') return permanentlyDeleteUser(member.id);
            const response =
              how === 'removal'
                ? await remove(owner, id, membershipId)
                : await send(member, 'POST', `/organizations/${id}/leave`);
            expect(response.statusCode).toBe(200);
          };
          const [answers] = await Promise.all([
            Promise.all(bodies.map((body) => upgrade(member, id, body))),
            end(),
          ]);
          // 401, 403 or 409 when the end came first. A deadlock would be a 500
          for (const { statusCode } of answers) expect([200, 401, 403, 409]).toContain(statusCode);
          expect((await shareRow(id, member))!.previousEncryptedKey).toBeNull();
        }
      }
    );
  });

  it.each(['removal', 'account deletion'])(
    'does not touch a share with no copy at %s, and a confirmation stays repeatable',
    async (how) => {
      const { owner, member, id, membershipId } = await orgWithMember('still');
      const { encryptedKey } = await upgraded(member, id);
      for (let i = 0; i < 2; i++) {
        const url = `/workspace/${id}/key-share/confirm`;
        expect((await post(member, url, { encryptedKey })).statusCode).toBe(200);
      }
      const before = (await shareRow(id, member))!.updatedAt;
      if (how === 'removal') {
        expect((await remove(owner, id, membershipId)).statusCode).toBe(200);
      } else {
        const { permanentlyDeleteUser } =
          await import('../../src/modules/gdpr/account-deletion.service.js');
        await permanentlyDeleteUser(member.id);
      }
      expect((await shareRow(id, member))!.updatedAt).toEqual(before);
    }
  );

  it.each(['removal', 'leave', 'account deletion'])(
    'drops the kept copy and the access at %s',
    async (how) => {
      const owner = await newMember('boss');
      const member = await newMember('gone');
      const { id, key } = await encryptedOrg(owner, 'gone');
      const { id: membershipId } = await join(id, member, 'MEMBER');
      const box = await e2ee.encryptForRecipient(
        key,
        owner.classical.privateKey,
        member.classical.publicKey
      );
      await post(owner, `/workspace/${id}/key-shares`, {
        targetUserId: member.id,
        encryptedKey: b64(box.encryptedKey),
        nonce: b64(box.nonce),
        sharedByPublicKey: b64(owner.classical.publicKey),
      });
      await upgraded(member, id);
      expect((await shareRow(id, member))!.previousEncryptedKey).not.toBeNull();

      if (how === 'removal') {
        const url = `/organizations/${id}/members/${membershipId}`;
        expect((await send(owner, 'DELETE', url)).statusCode).toBe(200);
      } else if (how === 'leave') {
        expect((await send(member, 'POST', `/organizations/${id}/leave`)).statusCode).toBe(200);
      } else {
        const { permanentlyDeleteUser } =
          await import('../../src/modules/gdpr/account-deletion.service.js');
        await permanentlyDeleteUser(member.id);
      }

      expect(await shareRow(id, member)).toMatchObject({
        previousEncryptedKey: null,
        previousNonce: null,
        previousSharedByPublicKey: null,
      });
      expect(await ownShare(member, id)).toBeNull();
      const list = await send(owner, 'GET', `/encryption/workspace/${id}/key-shares`);
      expect(list.json().data.map((s: { userId: string }) => s.userId)).toEqual([owner.id]);
      expect(await heldKey(owner, id)).toEqual(key);
    }
  );
});
