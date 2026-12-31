/**
 * LD-23.1 on PostgreSQL and on disk: the "encrypted" column of migration 014, and what an
 * encrypted workspace stores for an upload. Skipped unless ADOPTION_TEST_DATABASE_URL names a
 * test database. The last part follows the keys after encryption is turned off. It works in its own schema with a test prefix and drops only that.
 *
 *   ADOPTION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test encrypted-uploads.db
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import {
  decryptFromSender,
  encrypt,
  encryptForRecipient,
  generateKey,
  generateKeyPair,
  openFile,
  sealFile,
  serialise,
} from '@librediary/shared/crypto';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.ADOPTION_TEST_DATABASE_URL;
const PREFIX = 't23_';
const SCHEMA = `${PREFIX}uploads_${process.pid}`;
const ORG = 'sealed';
const PLAIN_ORG = 'plain';
const OWNER = 'u-owner';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

describe.skipIf(!databaseUrl)('encrypted uploads on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let token: string;
  let storage: string;
  let workspaceKey: Uint8Array;

  beforeAll(async () => {
    storage = mkdtempSync(join(tmpdir(), 'librediary-uploads-'));
    workspaceKey = await generateKey();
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
    vi.stubEnv('STORAGE_LOCAL_PATH', storage);
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    app = await buildApp();
    await app.ready();

    await db.user.create({
      data: { id: OWNER, email: 'owner@example.com', name: OWNER, emailVerified: true },
    });
    token = (await createSession({ userId: OWNER })).token;
    for (const id of [ORG, PLAIN_ORG]) {
      await db.organization.create({
        data: { id, name: id, slug: id, isEncrypted: id === ORG },
      });
      await db.organizationMember.create({
        data: { organizationId: id, userId: OWNER, role: 'OWNER' },
      });
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    rmSync(storage, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const cookies = () => ({ session_token: token, csrf_token: 'csrf' });

  async function upload(
    orgId: string,
    bytes: Uint8Array,
    fields: Record<string, string> = {},
    key?: string
  ) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'photo.png');
    const encoded = new Response(form);
    return app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${orgId}/files`,
      cookies: cookies(),
      headers: {
        'x-csrf-token': 'csrf',
        'content-type': encoded.headers.get('content-type')!,
        ...(key && { 'idempotency-key': key }),
      },
      payload: Buffer.from(await encoded.arrayBuffer()),
    });
  }

  it('adds the column to an older File table, keeps its rows and can run again', async () => {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query(`SET search_path TO "${SCHEMA}"`);
      await client.query('ALTER TABLE "File" DROP COLUMN "encrypted"');
      await client.query('ALTER TABLE "Organization" DROP COLUMN IF EXISTS "hasFileKeys"');
      await client.query(
        `INSERT INTO "Organization" ("id", "name", "slug", "encryptionDisabledAt", "updatedAt")
         VALUES ('grace', 'grace', 'grace', now(), now())`
      );
      await client.query(
        `INSERT INTO "File" ("id", "organizationId", "name", "originalName", "mimeType", "size",
          "storageType", "storagePath", "uploadedById")
         VALUES ('old', '${ORG}', 'old.png', 'old.png', 'image/png', 1, 'LOCAL', 'x', '${OWNER}')`
      );
      const sql = readFileSync(
        new URL('../../prisma/migrations/014_file_encrypted.sql', import.meta.url),
        'utf8'
      );
      await client.query(sql);
      await client.query(sql);
    } finally {
      await client.end();
    }
    expect(await db.file.findUnique({ where: { id: 'old' } })).toMatchObject({
      name: 'old.png',
      encrypted: false,
    });
    // An encrypted workspace, and one in its grace period, may hold ciphertext already
    const flags = await db.organization.findMany({
      where: { id: { in: [ORG, PLAIN_ORG, 'grace'] } },
      orderBy: { id: 'asc' },
      select: { id: true, hasFileKeys: true },
    });
    expect(flags).toEqual([
      { id: 'grace', hasFileKeys: true },
      { id: PLAIN_ORG, hasFileKeys: false },
      { id: ORG, hasFileKeys: true },
    ]);
  });

  it('stores ciphertext on the disk, and the browser opens what /uploads serves', async () => {
    const sealed = await sealFile(PNG, workspaceKey, ORG);
    const response = await upload(ORG, sealed, { encrypted: 'true' });
    expect(response.statusCode).toBe(201);
    const { file } = response.json().data;
    expect(file.encrypted).toBe(true);

    const stored = readFileSync(join(storage, file.storagePath));
    expect(stored.subarray(0, 8)).not.toEqual(PNG.subarray(0, 8));
    expect(stored.includes(PNG.subarray(0, 8))).toBe(false);

    const served = await app.inject({ url: file.url, cookies: cookies() });
    expect(served.statusCode).toBe(200);
    expect(Buffer.from(await openFile(served.rawPayload, workspaceKey, ORG))).toEqual(PNG);
    // Access is as before: no session, no file
    expect((await app.inject({ url: file.url })).statusCode).toBe(404);

    const download = await app.inject({
      url: `/api/v1/organizations/${ORG}/files/${file.id}/download`,
      cookies: cookies(),
    });
    expect(Buffer.from(await openFile(download.rawPayload, workspaceKey, ORG))).toEqual(PNG);
  });

  it('refuses a readable file and leaves no row and no bytes', async () => {
    const before = { rows: await db.file.count(), files: readdirSync(join(storage, ORG)).length };
    for (const fields of [{}, { encrypted: 'false' }, { encrypted: 'true' }]) {
      const response = await upload(ORG, PNG, fields as Record<string, string>);
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('FILE_NOT_ENCRYPTED');
    }
    expect({
      rows: await db.file.count(),
      files: readdirSync(join(storage, ORG)).length,
    }).toEqual(before);
  });

  it('stores one file for a retry with the same ciphertext and refuses another ciphertext', async () => {
    const sealed = await sealFile(PNG, workspaceKey, ORG);
    const first = await upload(ORG, sealed, { encrypted: 'true' }, 'offline-key-1');
    const again = await upload(ORG, sealed, { encrypted: 'true' }, 'offline-key-1');
    expect(again.json().data.file.id).toBe(first.json().data.file.id);

    const other = await sealFile(PNG, workspaceKey, ORG);
    const refused = await upload(ORG, other, { encrypted: 'true' }, 'offline-key-1');
    expect(refused.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('takes the logo of an owner as it is', async () => {
    const response = await upload(ORG, PNG, { purpose: 'logo' });
    expect(response.statusCode).toBe(201);
    expect(response.json().data.file.encrypted).toBe(false);
  });

  it('leaves a plain workspace as it was', async () => {
    const response = await upload(PLAIN_ORG, PNG);
    expect(response.statusCode).toBe(201);
    const { file } = response.json().data;
    expect(file).toMatchObject({ encrypted: false, mimeType: 'image/png', size: PNG.length });
    expect(readFileSync(join(storage, file.storagePath))).toEqual(PNG);
  });

  describe('after encryption is turned off', () => {
    const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
    const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
    const DAY = 24 * 60 * 60 * 1000;
    let pair: { publicKey: Uint8Array; privateKey: Uint8Array };

    beforeAll(async () => {
      pair = await generateKeyPair();
    });

    /** What the browser sends to enable encryption with a new key. */
    async function newShare(key: Uint8Array) {
      const share = await encryptForRecipient(key, pair.privateKey, pair.publicKey);
      return {
        encryptedKey: base64(share.encryptedKey),
        nonce: base64(share.nonce),
        sharedByPublicKey: base64(pair.publicKey),
      };
    }

    async function call(orgId: string, action: string, payload: object = {}, session = token) {
      return app.inject({
        method: 'POST',
        url: `/api/v1/encryption/workspace/${orgId}/${action}`,
        cookies: { session_token: session, csrf_token: 'csrf' },
        headers: { 'x-csrf-token': 'csrf' },
        payload,
      });
    }

    /** The workspace key as the browser gets it: from the member's own key share. */
    async function heldKey(orgId: string, session = token): Promise<Uint8Array | null> {
      const response = await app.inject({
        url: `/api/v1/encryption/workspace/${orgId}/key-share`,
        cookies: { session_token: session, csrf_token: 'csrf' },
      });
      if (response.statusCode !== 200) return null;
      const share = response.json().data;
      return decryptFromSender(
        { encryptedKey: bytesOf(share.encryptedKey), nonce: bytesOf(share.nonce) },
        pair.privateKey,
        bytesOf(share.sharedByPublicKey)
      );
    }

    async function encryptedOrg(id: string): Promise<Uint8Array> {
      await db.organization.create({ data: { id, name: id, slug: id } });
      await db.organizationMember.create({
        data: { organizationId: id, userId: OWNER, role: 'OWNER' },
      });
      const key = await generateKey();
      const enabled = await call(id, 'enable', await newShare(key));
      expect(enabled.statusCode).toBe(200);
      return key;
    }

    async function disable(id: string) {
      await db.encryptionChangeRequest.create({
        data: {
          organizationId: id,
          requestedById: OWNER,
          type: 'DISABLE',
          status: 'VERIFIED',
          verificationCodeHash: 'x',
          verificationExpiresAt: new Date(Date.now() + DAY),
        },
      });
      expect((await call(id, 'disable')).statusCode).toBe(200);
    }

    async function endGracePeriod(id: string) {
      await db.organization.update({
        where: { id },
        data: { encryptionDisabledAt: new Date(Date.now() - 8 * DAY) },
      });
      const { purgeEncryptedData } =
        await import('../../src/modules/encryption/encryption.service.js');
      expect(await purgeEncryptedData(id)).toBe(true);
    }

    const flagOf = async (id: string) =>
      (await db.organization.findUniqueOrThrow({ where: { id } })).hasFileKeys;

    it('opens a sealed file with the kept key after the purge', async () => {
      const id = 'kept';
      const key = await encryptedOrg(id);
      const sent = await upload(id, await sealFile(PNG, key, id), { encrypted: 'true' });
      expect(sent.statusCode).toBe(201);

      await disable(id);
      await endGracePeriod(id);

      const held = await heldKey(id);
      expect(held).not.toBeNull();
      const { file } = sent.json().data;
      const served = await app.inject({ url: file.url, cookies: cookies() });
      expect(Buffer.from(await openFile(served.rawPayload, held!, id))).toEqual(PNG);

      // The web app learns it from these answers: without the flag it would show ciphertext
      const one = await app.inject({ url: `/api/v1/organizations/${id}`, cookies: cookies() });
      expect(one.json().data.organization).toMatchObject({ isEncrypted: false, hasFileKeys: true });
      const me = await app.inject({ url: '/api/v1/auth/me', cookies: cookies() });
      const flags = new Map(
        me
          .json()
          .data.organizations.map((org: { id: string; hasFileKeys: boolean }) => [
            org.id,
            org.hasFileKeys,
          ])
      );
      expect(flags.get(id)).toBe(true);
      expect(flags.get(PLAIN_ORG)).toBe(false);
    });

    it('keeps the key for a file in the old form, which has no encrypted mark', async () => {
      const id = 'kept-old';
      const key = await encryptedOrg(id);
      await db.file.create({
        data: {
          organizationId: id,
          name: 'old.pdf',
          originalName: 'old.pdf',
          mimeType: 'application/pdf',
          size: serialise(await encrypt(PNG, key)).length,
          storageType: 'LOCAL',
          storagePath: `${id}/old.pdf`,
          uploadedById: OWNER,
        },
      });
      await disable(id);
      await endGracePeriod(id);
      expect(await heldKey(id)).toEqual(key);
    });

    it('deletes the keys of a workspace with no file', async () => {
      const id = 'no-files';
      await encryptedOrg(id);
      expect(await flagOf(id)).toBe(true);
      await disable(id);
      await endGracePeriod(id);
      expect(await heldKey(id)).toBeNull();
      expect(await flagOf(id)).toBe(false);
      // Nothing needs the old key, so a new one is right
      expect((await call(id, 'enable', await newShare(await generateKey()))).statusCode).toBe(200);
    });

    it.each(['in the grace period', 'after the purge'])(
      'refuses a new key %s and enables again with the kept one',
      async (when) => {
        const id = when === 'after the purge' ? 'again-late' : 'again-soon';
        const key = await encryptedOrg(id);
        await upload(id, await sealFile(PNG, key, id), { encrypted: 'true' });
        await disable(id);
        if (when === 'after the purge') await endGracePeriod(id);

        const refused = await call(id, 'enable', await newShare(await generateKey()));
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error.code).toBe('WORKSPACE_KEY_EXISTS');
        expect(await heldKey(id)).toEqual(key);
        expect((await db.organization.findUniqueOrThrow({ where: { id } })).isEncrypted).toBe(
          false
        );

        expect((await call(id, 'enable', { reuseKey: true })).statusCode).toBe(200);
        expect(await heldKey(id)).toEqual(key);
        expect(await db.organization.findUniqueOrThrow({ where: { id } })).toMatchObject({
          isEncrypted: true,
          encryptionDisabledAt: null,
        });
      }
    );

    it('refuses an admin who holds no kept key, with a new key or without', async () => {
      const id = 'other-admin';
      const key = await encryptedOrg(id);
      await upload(id, await sealFile(PNG, key, id), { encrypted: 'true' });
      await disable(id);
      await endGracePeriod(id);

      await db.user.create({
        data: { id: 'u-admin', email: 'admin@example.com', name: 'A', emailVerified: true },
      });
      await db.organizationMember.create({
        data: { organizationId: id, userId: 'u-admin', role: 'ADMIN' },
      });
      const { createSession } = await import('../../src/services/session.service.js');
      const admin = (await createSession({ userId: 'u-admin' })).token;

      const fresh = await call(id, 'enable', await newShare(await generateKey()), admin);
      expect(fresh.json().error.code).toBe('WORKSPACE_KEY_EXISTS');
      const reuse = await call(id, 'enable', { reuseKey: true }, admin);
      expect(reuse.statusCode).toBe(409);
      expect(reuse.json().error.code).toBe('WORKSPACE_KEY_NOT_HELD');
      expect(await heldKey(id)).toEqual(key);
    });

    it('lets one of two enables at the same time win, with its own key', async () => {
      const id = 'race';
      await db.organization.create({ data: { id, name: id, slug: id } });
      await db.organizationMember.create({
        data: { organizationId: id, userId: OWNER, role: 'OWNER' },
      });
      const keys = [await generateKey(), await generateKey()];
      const answers = await Promise.all(
        keys.map(async (key) => call(id, 'enable', await newShare(key)))
      );
      expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 400]);
      const winner = answers.findIndex(({ statusCode }) => statusCode === 200);
      expect(await heldKey(id)).toEqual(keys[winner]);
    });

    it('gives a removed member no kept key, and the others keep theirs', async () => {
      const id = 'removal';
      const key = await encryptedOrg(id);
      await upload(id, await sealFile(PNG, key, id), { encrypted: 'true' });
      await db.user.create({
        data: { id: 'u-gone', email: 'gone@example.com', name: 'G', emailVerified: true },
      });
      const membership = await db.organizationMember.create({
        data: { organizationId: id, userId: 'u-gone', role: 'MEMBER' },
      });
      await db.workspaceKeyShare.create({
        data: { organizationId: id, userId: 'u-gone', ...(await newShare(key)) },
      });
      const { createSession } = await import('../../src/services/session.service.js');
      const gone = (await createSession({ userId: 'u-gone' })).token;
      await disable(id);
      await endGracePeriod(id);
      expect(await heldKey(id, gone)).toEqual(key);

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/v1/organizations/${id}/members/${membership.id}`,
        cookies: cookies(),
        headers: { 'x-csrf-token': 'csrf' },
      });
      expect(removed.statusCode).toBe(200);
      expect(await heldKey(id, gone)).toBeNull();
      expect(await heldKey(id)).toEqual(key);
    });
  });
});
