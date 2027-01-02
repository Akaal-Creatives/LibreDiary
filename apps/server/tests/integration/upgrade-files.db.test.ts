/**
 * LD-25.3 on PostgreSQL and a real folder: the files of a workspace in the upgrade. Skipped unless
 * UPGRADE_TEST_DATABASE_URL names a test database. It works in its own schema with a test prefix
 * and in a temporary folder, and deletes only those.
 *
 *   UPGRADE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test upgrade-files.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { fileEnvelopePrefix } from '@librediary/shared/utils';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type { StorageProvider } from '../../src/modules/files/storage/index.js';

const databaseUrl = process.env.UPGRADE_TEST_DATABASE_URL;
const PREFIX = 't253_';
const SCHEMA = `${PREFIX}files_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const OTHER = 'org-2';
const ADMIN = 'u-admin';
const MEMBER = 'u-member';

const ADDRESS = `${ORG}/picture.png`;
const sealedFile = (size = 80) =>
  Buffer.concat([Buffer.from(fileEnvelopePrefix()), randomBytes(size)]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe.skipIf(!databaseUrl)('converting the files of a workspace', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let root: string;
  let storage: StorageProvider;
  let sign: (key: string) => { exp: number; sig: string };
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-upgrade-files-'));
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
    vi.stubEnv('E2EE_UPGRADE_ENABLED', 'true');
    vi.stubEnv('STORAGE_MAX_FILE_SIZE', '1000');
    vi.stubEnv('STORAGE_TYPE', 'LOCAL');
    vi.stubEnv('STORAGE_LOCAL_PATH', root);
    vi.stubEnv('BACKUP_STORAGE_TYPE', 'LOCAL');
    vi.stubEnv('BACKUP_LOCAL_PATH', path.join(root, 'backups'));
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    storage = (await import('../../src/modules/files/storage/index.js')).getStorageProvider();
    sign = (await import('../../src/lib/upload-signing.js')).signUploadPath;
    app = await buildApp();
    await app.ready();
    for (const id of [ADMIN, MEMBER]) {
      await db.user.create({ data: { id, email: `${id}@example.com`, emailVerified: true } });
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
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.organization.deleteMany();
    fs.rmSync(path.join(root, ORG), { recursive: true, force: true });
    for (const id of [ORG, OTHER]) {
      await db.organization.create({
        data: {
          id,
          name: id,
          slug: id,
          isEncrypted: true,
          contentFormat: 2,
          keyEpoch: 2,
          contentUpgradeStartedAt: new Date(),
          members: {
            create: [
              { userId: ADMIN, role: 'ADMIN' },
              { userId: MEMBER, role: 'MEMBER' },
            ],
          },
          keyShares: {
            create: {
              userId: ADMIN,
              version: 2,
              keyEpoch: 2,
              encryptedKey: 'x',
              nonce: '',
              sharedByPublicKey: '',
            },
          },
        },
      });
    }
  });

  const api = '/api/v1';
  const call = (method: 'GET' | 'PUT' | 'DELETE', url: string, options: object = {}) =>
    app.inject({
      method,
      url,
      cookies: { session_token: tokens[ADMIN]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...options,
    });
  const itemUrl = (id = 'f') => `${api}/encryption/workspace/${ORG}/upgrade/files/${id}`;
  const listUrl = `${api}/encryption/workspace/${ORG}/upgrade/items?kind=FILE`;
  const listed = async () => (await call('GET', listUrl)).json().data.items;

  /** The multipart body of a browser: the fields, then the file. */
  function put(bytes: Buffer, fields: Record<string, string>, userId = ADMIN) {
    const edge = 'edge-of-the-test';
    const parts = Object.entries(fields).map(
      ([name, value]) =>
        `--${edge}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    );
    const start = `--${edge}\r\nContent-Disposition: form-data; name="file"; filename="f"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    return call('PUT', itemUrl(), {
      cookies: { session_token: tokens[userId]!, csrf_token: 'csrf' },
      headers: {
        'x-csrf-token': 'csrf',
        'content-type': `multipart/form-data; boundary=${edge}`,
      },
      payload: Buffer.concat([
        Buffer.from(parts.join('') + start),
        bytes,
        Buffer.from(`\r\n--${edge}--\r\n`),
      ]),
    });
  }

  async function given(bytes: Buffer, data: Partial<Prisma.FileUncheckedCreateInput> = {}) {
    await storage.upload(ADDRESS, bytes, 'image/png');
    return db.file.create({
      data: {
        id: 'f',
        organizationId: ORG,
        uploadedById: MEMBER,
        name: 'picture.png',
        originalName: 'holiday.png',
        mimeType: 'image/png',
        size: bytes.byteLength,
        storageType: 'LOCAL',
        storagePath: ADDRESS,
        url: `/uploads/${ADDRESS}`,
        ...data,
      },
    });
  }
  const theFile = () => db.file.findUniqueOrThrow({ where: { id: 'f' } });
  const objects = () => fs.readdirSync(path.join(root, ORG));
  const convert = (old: Buffer, bytes: Buffer) =>
    put(bytes, { sourceDigest: sha256(old), keyEpoch: '2' });
  const expectError = (answer: { json(): unknown }, code: string) =>
    expect(answer.json()).toMatchObject({ success: false, error: { code } });

  it.each([
    ['readable', Buffer.from('readable picture'), { encrypted: false }],
    ['sealed with the old key', sealedFile(), { encrypted: true }],
    ['sealed, but not marked as that', sealedFile(), { encrypted: false }],
  ])('moves a file that is %s to sealed bytes under the same address', async (_n, old, data) => {
    await given(old, data);
    expect(await listed()).toEqual([{ id: 'f', exposed: !data.encrypted }]);

    const read = await call('GET', itemUrl());
    expect(read.rawPayload.equals(old)).toBe(true);
    expect(read.headers).toMatchObject({
      'x-key-epoch': '1',
      'cache-control': 'no-store',
      'content-type': 'application/octet-stream',
    });

    const sealed = sealedFile(200);
    expect((await convert(old, sealed)).json()).toEqual({ success: true });
    const row = await theFile();
    expect(row).toMatchObject({
      storagePath: ADDRESS,
      url: `/uploads/${ADDRESS}`,
      encrypted: true,
      keyEpoch: 2,
      size: sealed.byteLength,
      replacedPath: null,
    });
    // One object: the new one
    expect(objects()).toEqual([path.basename(row.contentPath!)]);
    expect(await listed()).toEqual([]);
    expectError(await call('GET', itemUrl()), 'ITEM_ALREADY_CONVERTED');

    const { exp, sig } = sign(ADDRESS);
    for (const url of [
      `/uploads/${ADDRESS}`,
      `/uploads/${ADDRESS}?exp=${exp}&sig=${sig}`,
      `${api}/organizations/${ORG}/files/f/download`,
    ]) {
      const answer = await call('GET', url);
      expect(answer.statusCode, url).toBe(200);
      expect(answer.rawPayload.equals(sealed), url).toBe(true);
      if (!url.includes('sig=')) expect(answer.headers['x-key-epoch'], url).toBe('2');
    }
  });

  it('tells no answer of the API where the bytes are, and deletes them with the file', async () => {
    const old = Buffer.from('readable');
    await given(old);
    await convert(old, sealedFile());
    const { contentPath } = await theFile();
    const files = `${api}/organizations/${ORG}/files`;
    for (const url of [files, `${files}/f`]) {
      const { body, statusCode } = await call('GET', url);
      expect(statusCode).toBe(200);
      expect(body).toContain(ADDRESS);
      expect(body).not.toContain(path.basename(contentPath!));
      expect(body).not.toMatch(/contentPath|replacedPath/);
    }
    expect((await call('DELETE', `${files}/f`)).statusCode).toBe(200);
    expect(objects()).toEqual([]);
    expect(await db.file.count()).toBe(0);
  });

  it('puts the new bytes in a backup and in the data export of a member', async () => {
    const { executeOrgBackup } = await import('../../src/modules/backups/backup.service.js');
    const { executeDataExport } = await import('../../src/modules/gdpr/data-export.service.js');
    const old = Buffer.from('readable');
    await given(old);
    const sealed = sealedFile();
    await convert(old, sealed);

    const backup = await db.backup.create({
      data: { type: 'ORGANISATION', organizationId: ORG, triggeredById: ADMIN },
    });
    await executeOrgBackup(backup.id);
    const { storagePath } = await db.backup.findUniqueOrThrow({ where: { id: backup.id } });
    const archive = path.join(root, 'backups', storagePath!);
    const inBackup = execFileSync('tar', ['-xzOf', archive, 'files/picture.png']);
    expect(inBackup.equals(sealed)).toBe(true);

    const dataExport = await db.dataExport.create({ data: { userId: MEMBER } });
    await executeDataExport(dataExport.id);
    const zip = (await db.dataExport.findUniqueOrThrow({ where: { id: dataExport.id } }))
      .storagePath!;
    expect(execFileSync('unzip', ['-p', zip, 'files/holiday.png']).equals(sealed)).toBe(true);
  });

  it('counts a file as not converted until the old bytes are gone', async () => {
    const old = Buffer.from('readable');
    await given(old);
    const sealed = sealedFile();
    vi.spyOn(storage, 'delete').mockRejectedValue(new Error('disk'));
    expect((await convert(old, sealed)).statusCode).toBe(200);
    expect(await theFile()).toMatchObject({ replacedPath: ADDRESS, keyEpoch: 2 });
    expect(objects()).toHaveLength(2);
    expect(await listed()).toEqual([{ id: 'f', exposed: true }]);
    expectError(await call('GET', itemUrl()), 'STORAGE_FAILED');
    // The old bytes are still there, but nobody gets them
    expect((await call('GET', `/uploads/${ADDRESS}`)).rawPayload.equals(sealed)).toBe(true);

    vi.restoreAllMocks();
    expect(await listed()).toEqual([]);
    expect(objects()).toEqual([path.basename((await theFile()).contentPath!)]);
  });

  it('keeps the new bytes when the commit went through but its answer was lost', async () => {
    const old = Buffer.from('readable');
    await given(old);
    const real = db.$transaction.bind(db) as (work: unknown) => Promise<unknown>;
    let calls = 0;
    vi.spyOn(db, '$transaction').mockImplementation((async (work: unknown) => {
      const result = await real(work);
      // The first one reads the file, the second one stores it
      if (++calls === 2) throw new Error('connection lost');
      return result;
    }) as never);
    const sealed = sealedFile();
    expect((await convert(old, sealed)).statusCode).toBe(500);
    vi.restoreAllMocks();
    expect((await call('GET', `/uploads/${ADDRESS}`)).rawPayload.equals(sealed)).toBe(true);
    expect(await listed()).toEqual([]);
  });

  it('stores one of two submits, and leaves no other object', async () => {
    const old = Buffer.from('readable');
    await given(old);
    const sent = [sealedFile(), sealedFile()];
    const answers = await Promise.all(sent.map((bytes) => convert(old, bytes)));
    expect(answers.filter((a) => a.statusCode === 200)).toHaveLength(1);
    const winner = sent[answers.findIndex((a) => a.statusCode === 200)]!;
    expect((await call('GET', `/uploads/${ADDRESS}`)).rawPayload.equals(winner)).toBe(true);
    expect(await listed()).toEqual([]);
    expect(objects()).toHaveLength(1);
  });

  const OLD = Buffer.from('readable');
  const fields = { sourceDigest: sha256(OLD), keyEpoch: '2' };
  it.each<[string, Buffer, Record<string, string>, string]>([
    ['readable bytes', Buffer.from('x'.repeat(100)), fields, 'ITEM_REFUSED'],
    ['too many bytes', sealedFile(1050), fields, 'ITEM_TOO_LARGE'],
    ['the old key', sealedFile(), { ...fields, keyEpoch: '1' }, 'KEY_EPOCH_OUTDATED'],
    ['no number of a key', sealedFile(), { sourceDigest: sha256(OLD) }, 'KEY_EPOCH_OUTDATED'],
    [
      'a browser that read a part of the file',
      sealedFile(),
      { ...fields, sourceDigest: sha256(OLD.subarray(1)) },
      'ITEM_CHANGED',
    ],
    ['no digest', sealedFile(), { keyEpoch: '2' }, 'VALIDATION_ERROR'],
    ['an unknown field', sealedFile(), { ...fields, name: 'x' }, 'VALIDATION_ERROR'],
  ])('changes nothing for %s', async (_name, bytes, sent, code) => {
    await given(OLD);
    const before = await theFile();
    expectError(await put(bytes, sent), code);
    expect(await theFile()).toEqual(before);
    expect(objects()).toEqual(['picture.png']);
  });

  it('says so when the storage does not have the bytes', async () => {
    await given(OLD);
    await storage.delete(ADDRESS);
    expectError(await call('GET', itemUrl()), 'ITEM_CONTENT_MISSING');
    expectError(await put(sealedFile(), fields), 'ITEM_CONTENT_MISSING');
    expect(objects()).toEqual([]);
  });

  it('gives no file to an admin who does not hold the present key, and takes none', async () => {
    await given(OLD);
    await db.workspaceKeyShare.deleteMany();
    expectError(await call('GET', itemUrl()), 'WORKSPACE_KEY_NOT_HELD');
    expectError(await put(sealedFile(), fields), 'WORKSPACE_KEY_NOT_HELD');
    expect(objects()).toEqual(['picture.png']);
  });

  it('leaves the logo readable, and refuses others', async () => {
    await given(OLD);
    expect((await put(sealedFile(), fields, MEMBER)).statusCode).toBe(403);
    const asMember = { cookies: { session_token: tokens[MEMBER]! } };
    expect((await call('GET', itemUrl(), asMember)).statusCode).toBe(403);
    expectError(await call('PUT', itemUrl(), { payload: { a: 1 } }), 'NO_FILE');

    await db.organization.update({ where: { id: ORG }, data: { logoUrl: `/uploads/${ADDRESS}` } });
    expect(await listed()).toEqual([]);
    expectError(await put(sealedFile(), fields), 'ITEM_ALREADY_CONVERTED');

    await db.organization.update({
      where: { id: ORG },
      data: { logoUrl: null, contentUpgradedAt: new Date() },
    });
    expectError(await call('GET', itemUrl()), 'UPGRADE_NOT_RUNNING');
    await db.file.update({ where: { id: 'f' }, data: { organizationId: OTHER } });
    await db.organization.update({ where: { id: ORG }, data: { contentUpgradedAt: null } });
    expectError(await call('GET', itemUrl()), 'ITEM_NOT_FOUND');
    expect(objects()).toEqual(['picture.png']);
  });
});
