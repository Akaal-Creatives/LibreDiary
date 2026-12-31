/**
 * Recovery with the recovery key, end to end on PostgreSQL with real crypto:
 * set up keys, encrypt a workspace, recover, unlock with the new passphrase and
 * read a page. Skipped unless RECOVERY_TEST_DATABASE_URL names a test database.
 * It works in its own schema with a test prefix and drops only that.
 *
 *   RECOVERY_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test recovery.db
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import * as e2ee from '@librediary/shared/crypto';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.RECOVERY_TEST_DATABASE_URL;
const PREFIX = 't21_';
const SCHEMA = `${PREFIX}recovery_${process.pid}`;
const USER = 'u-recover';
const ORG = 'sealed';
const PAGE = 'page-sealed';
const PAGE_TEXT = '<p>Only members can read this</p>';
const KEY_PARAMS = { memoryLimit: 65536, opsLimit: 3 };

const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const hash = (recoveryKey: string) =>
  createHash('sha256').update(recoveryKey, 'utf8').digest('base64');

async function recoveryFields(masterKey: Uint8Array) {
  const recovery = await e2ee.generateRecoveryKey(masterKey);
  return {
    recoveryKey: recovery.recoveryKey,
    fields: {
      recoveryEncryptedMasterKey: {
        version: recovery.encryptedMasterKey.version,
        iv: b64(recovery.encryptedMasterKey.iv),
        ciphertext: b64(recovery.encryptedMasterKey.ciphertext),
      },
      recoverySalt: b64(recovery.salt),
      recoveryKeyHash: hash(recovery.recoveryKey),
    },
  };
}

describe.skipIf(!databaseUrl)('recovery with the recovery key on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let token: string;
  let firstRecoveryKey: string;
  let workspaceKey: Uint8Array;

  const send = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1/encryption${url}`,
      cookies: { session_token: token, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });

  /** The stored public key and key share, as bytes from the database. */
  async function keyRows() {
    const { rows } = await sql.query(
      `SELECT u."publicKey", s."encryptedKey", s."nonce", s."sharedByPublicKey", s."updatedAt"
       FROM "${SCHEMA}"."UserEncryption" u
       JOIN "${SCHEMA}"."WorkspaceKeyShare" s ON s."userId" = u."userId"
       WHERE u."userId" = $1`,
      [USER]
    );
    return rows;
  }

  async function storedData() {
    const response = await send('GET', '/data');
    expect(response.statusCode).toBe(200);
    return response.json().data as {
      encryptedPrivateKey: string;
      keySalt: string;
      recoveryEncryptedMasterKey: { version: number; iv: string; ciphertext: string };
      recoverySalt: string;
    };
  }

  /** What the browser does: open the private key with the recovery key, wrap it again. */
  async function recoverBody(recoveryKey: string, newPassphrase: string) {
    const data = await storedData();
    const masterKey = await e2ee.recoverMasterKey(
      recoveryKey,
      {
        version: data.recoveryEncryptedMasterKey.version,
        iv: unb64(data.recoveryEncryptedMasterKey.iv),
        ciphertext: unb64(data.recoveryEncryptedMasterKey.ciphertext),
      },
      unb64(data.recoverySalt)
    );
    const privateKey = await e2ee.unwrapKey(unb64(data.encryptedPrivateKey), masterKey);
    const { key: newKey, salt } = await e2ee.deriveKeyFromPassphrase(newPassphrase);
    const recovery = await recoveryFields(newKey);
    return {
      recoveryKey: recovery.recoveryKey,
      body: {
        currentRecoveryKeyHash: hash(recoveryKey),
        encryptedPrivateKey: b64(await e2ee.wrapKey(privateKey, newKey)),
        keySalt: b64(salt),
        keyParams: KEY_PARAMS,
        ...recovery.fields,
      },
    };
  }

  /** What unlock does: derive the master key and open the private key. */
  async function unlock(passphrase: string) {
    const data = await storedData();
    const masterKey = await e2ee.deriveKeyFromPassphraseWithSalt(passphrase, unb64(data.keySalt));
    return e2ee.unwrapKey(unb64(data.encryptedPrivateKey), masterKey);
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
    const { createSession } = await import('../../src/services/session.service.js');
    app = await buildApp();
    await app.ready();

    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();

    await db.user.create({
      data: { id: USER, email: `${USER}@example.com`, name: USER, emailVerified: true },
    });
    token = (await createSession({ userId: USER })).token;
    await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
    await db.organizationMember.create({
      data: { organizationId: ORG, userId: USER, role: 'OWNER' },
    });

    // Set up keys as the browser does
    const { key: masterKey, salt } = await e2ee.deriveKeyFromPassphrase('first passphrase');
    const keyPair = await e2ee.generateKeyPair();
    const recovery = await recoveryFields(masterKey);
    firstRecoveryKey = recovery.recoveryKey;
    const setup = await send('POST', '/setup', {
      publicKey: b64(keyPair.publicKey),
      encryptedPrivateKey: b64(await e2ee.wrapKey(keyPair.privateKey, masterKey)),
      keySalt: b64(salt),
      keyParams: KEY_PARAMS,
      ...recovery.fields,
    });
    expect(setup.statusCode).toBe(201);

    // Encrypt the workspace: the owner shares the workspace key with their own key pair
    workspaceKey = await e2ee.generateKey();
    const share = await e2ee.encryptForRecipient(
      workspaceKey,
      keyPair.privateKey,
      keyPair.publicKey
    );
    const enable = await send('POST', `/workspace/${ORG}/enable`, {
      encryptedKey: b64(share.encryptedKey),
      nonce: b64(share.nonce),
      sharedByPublicKey: b64(keyPair.publicKey),
    });
    expect(enable.statusCode).toBe(200);

    const sealed = await e2ee.encrypt(new TextEncoder().encode(PAGE_TEXT), workspaceKey);
    await db.page.create({
      data: {
        id: PAGE,
        organizationId: ORG,
        createdById: USER,
        title: 'Sealed',
        htmlContent: b64(e2ee.serialise(sealed)),
      },
    });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    await sql?.end();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  });

  it('refuses a wrong recovery key and changes nothing', async () => {
    const before = await storedData();
    const { body } = await recoverBody(firstRecoveryKey, 'second passphrase');

    const response = await send('POST', '/recover', {
      ...body,
      currentRecoveryKeyHash: hash('not the recovery key'),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'RECOVERY_KEY_MISMATCH' } });
    expect(await storedData()).toEqual(before);
  }, 60_000);

  it('refuses a public key in the body', async () => {
    const { body } = await recoverBody(firstRecoveryKey, 'second passphrase');

    const response = await send('POST', '/recover', { ...body, publicKey: 'AAAA' });

    expect(response.statusCode).toBe(400);
  }, 60_000);

  it('recovers, keeps the key pair and shares, and reads the page after a new unlock', async () => {
    const keysBefore = await keyRows();
    expect(keysBefore).toHaveLength(1);
    const { body } = await recoverBody(firstRecoveryKey, 'second passphrase');

    const response = await send('POST', '/recover', body);

    expect(response.statusCode).toBe(200);
    expect(await keyRows()).toEqual(keysBefore);

    const privateKey = await unlock('second passphrase');
    const shareResponse = await send('GET', `/workspace/${ORG}/key-share`);
    expect(shareResponse.statusCode).toBe(200);
    const share = shareResponse.json().data as {
      encryptedKey: string;
      nonce: string;
      sharedByPublicKey: string;
    };
    const opened = e2ee.decryptFromSender(
      { encryptedKey: unb64(share.encryptedKey), nonce: unb64(share.nonce) },
      privateKey,
      unb64(share.sharedByPublicKey)
    );
    expect(opened).toEqual(workspaceKey);

    const page = await db.page.findUniqueOrThrow({ where: { id: PAGE } });
    const text = await e2ee.decrypt(e2ee.deserialise(unb64(page.htmlContent!)), opened);
    expect(new TextDecoder().decode(text)).toBe(PAGE_TEXT);
  }, 60_000);

  it('stops the old passphrase and the old recovery key after recovery', async () => {
    await expect(unlock('first passphrase')).rejects.toThrow();

    const before = await storedData();
    const { key: newKey, salt } = await e2ee.deriveKeyFromPassphrase('third passphrase');
    const stale = await send('POST', '/recover', {
      currentRecoveryKeyHash: hash(firstRecoveryKey),
      encryptedPrivateKey: b64(await e2ee.wrapKey(await e2ee.generateKey(), newKey)),
      keySalt: b64(salt),
      keyParams: KEY_PARAMS,
      ...(await recoveryFields(newKey)).fields,
    });

    expect(stale.statusCode).toBe(403);
    expect(stale.json()).toMatchObject({ error: { code: 'RECOVERY_KEY_MISMATCH' } });
    expect(await storedData()).toEqual(before);
    // The old recovery key cannot open the new recovery wrap at all
    await expect(recoverBody(firstRecoveryKey, 'third passphrase')).rejects.toThrow();
  }, 60_000);
});
