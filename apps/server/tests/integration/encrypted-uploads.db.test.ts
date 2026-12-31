/**
 * LD-23.1 on PostgreSQL and on disk: the "encrypted" column of migration 014, and what an
 * encrypted workspace stores for an upload. Skipped unless ADOPTION_TEST_DATABASE_URL names a
 * test database. It works in its own schema with a test prefix and drops only that.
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
import { generateKey, openFile, sealFile } from '@librediary/shared/crypto';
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
});
