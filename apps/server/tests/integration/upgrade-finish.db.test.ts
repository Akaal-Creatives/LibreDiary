/**
 * LD-25.3 on PostgreSQL: the items that do not convert, and the finish of the upgrade. Skipped
 * unless UPGRADE_TEST_DATABASE_URL names a test database. It works in its own schema with a test
 * prefix and in a temporary folder, and deletes only those.
 *
 *   UPGRADE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test upgrade-finish.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import {
  ENTRY_KIND_SNAPSHOT,
  ENTRY_VERSION,
  ENVELOPE_ARRAY,
  fileEnvelopePrefix,
} from '@librediary/shared/utils';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type * as YjsEncrypt from '../../src/modules/collaboration/yjs-encrypt.js';
import type { StorageProvider } from '../../src/modules/files/storage/index.js';

const databaseUrl = process.env.UPGRADE_TEST_DATABASE_URL;
const PREFIX = 't253_';
const SCHEMA = `${PREFIX}finish_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const ADMIN = 'u-admin';
const MEMBER = 'u-member';
const KEY_OF_A_MEMBER = randomBytes(1216).toString('base64');
const LINEAGE = 'lineage-1';
const LOCKED_KEY = randomBytes(61);

const sealedBytes = (size = 40) => Buffer.concat([Buffer.from([1]), randomBytes(size)]);
const sealedText = () => sealedBytes().toString('base64');
const sealedFile = () => Buffer.concat([Buffer.from(fileEnvelopePrefix()), randomBytes(80)]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** What a browser sends as the state: a document of sealed entries. */
function envelope(entryBytes = 60): string {
  const doc = new Y.Doc();
  const entry = new Uint8Array(randomBytes(entryBytes));
  entry.set([ENTRY_VERSION, ENTRY_KIND_SNAPSHOT]);
  doc.getArray(ENVELOPE_ARRAY).push([entry]);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
}
function readableState(text: string): Buffer {
  const doc = new Y.Doc();
  doc.getMap('annotations').set('note', text);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

describe.skipIf(!databaseUrl)('the finish of the upgrade', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let crypt: typeof YjsEncrypt;
  let root: string;
  let storage: StorageProvider;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-upgrade-finish-'));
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
    vi.stubEnv('STORAGE_TYPE', 'LOCAL');
    vi.stubEnv('STORAGE_LOCAL_PATH', root);
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    crypt = await import('../../src/modules/collaboration/yjs-encrypt.js');
    storage = (await import('../../src/modules/files/storage/index.js')).getStorageProvider();
    app = await buildApp();
    await app.ready();
    for (const id of [ADMIN, MEMBER]) {
      await db.user.create({ data: { id, email: `${id}@example.com`, emailVerified: true } });
      tokens[id] = (await createSession({ userId: id })).token;
      await db.userEncryption.create({
        data: {
          userId: id,
          publicKey: `classical-${id}`,
          pqPublicKey: KEY_OF_A_MEMBER,
          encryptedPrivateKey: 'x',
          keySalt: 'x',
          keyParams: {},
        },
      });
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
    await db.auditLog.deleteMany();
    await db.organization.deleteMany();
    await db.organization.create({
      data: {
        id: ORG,
        name: ORG,
        slug: ORG,
        isEncrypted: true,
        contentFormat: 2,
        keyEpoch: 2,
        contentUpgradeStartedAt: new Date(),
        lockedOldKey: LOCKED_KEY.toString('base64'),
        members: {
          create: [
            { userId: ADMIN, role: 'ADMIN' },
            { userId: MEMBER, role: 'MEMBER' },
          ],
        },
      },
    });
    const share = { organizationId: ORG, nonce: '', sharedByPublicKey: '', encryptedKey: 'x' };
    await db.workspaceKeyShare.create({
      data: { ...share, userId: ADMIN, version: 2, keyEpoch: 2 },
    });
    for (const userId of [ADMIN, MEMBER]) {
      await db.retiredKeyShare.create({ data: { ...share, userId, version: 1, keyEpoch: 1 } });
    }
  });

  const base = `/api/v1/encryption/workspace/${ORG}`;
  const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({
      method,
      url: `${base}/${url}`,
      cookies: { session_token: tokens[ADMIN]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });
  const expectError = (answer: { json(): unknown }, code: string, details?: object) =>
    expect(answer.json()).toMatchObject({
      success: false,
      error: { code, ...(details && { details }) },
    });
  const finish = (changes: object = {}) =>
    call('POST', 'upgrade/finish', {
      keyEpoch: 2,
      lockedOldKeyDigest: sha256(LOCKED_KEY),
      ...changes,
    });
  const theOrg = () => db.organization.findUniqueOrThrow({ where: { id: ORG } });
  async function expectNotFinished(
    answer: { statusCode: number; json(): unknown },
    code: string,
    details?: object
  ) {
    expectError(answer, code, details);
    expect((await theOrg()).contentUpgradedAt).toBeNull();
    expect(await db.retiredKeyShare.count()).toBe(2);
  }
  const digestOf = async (kind: string, id: string): Promise<string> =>
    (await call('GET', `upgrade/items/${kind}/${id}`)).json().data.digest;
  const confirm = async (kind: string, id: string, digest?: string) =>
    call('PUT', `upgrade/unopened/${kind}/${id}`, {
      digest: digest ?? (await digestOf(kind, id)),
      reason: 'DOES_NOT_OPEN',
    });
  const remove = (kind: string, id: string, query: Record<string, string>) =>
    call('DELETE', `upgrade/items/${kind}/${id}?${new URLSearchParams(query)}`);

  const ldye = (text: string) => new Uint8Array(crypt.encryptYjsState(readableState(text), ORG));
  const newState = () => ({
    yjsState: new Uint8Array(Buffer.from(envelope(), 'base64')),
    yjsFormat: 2,
    yjsKeyEpoch: 2,
  });
  const page = (data: Partial<Prisma.PageUncheckedCreateInput> = {}) =>
    db.page.create({
      data: {
        id: 'p',
        organizationId: ORG,
        createdById: MEMBER,
        syncState: 'SYNCED',
        yjsLineage: LINEAGE,
        ...data,
      },
    });
  const thePage = () => db.page.findUniqueOrThrow({ where: { id: 'p' } });
  /** A version that a browser sealed with the old key. */
  const oldVersion = (data: Partial<Prisma.PageVersionUncheckedCreateInput> = {}) =>
    db.pageVersion.create({
      data: {
        id: 'v',
        pageId: 'p',
        version: 1,
        title: 'v',
        createdById: MEMBER,
        htmlContent: sealedText(),
        ...data,
      },
    });
  async function file(bytes: Buffer, data: Partial<Prisma.FileUncheckedCreateInput> = {}) {
    await storage.upload(`${ORG}/a.png`, bytes, 'image/png');
    return db.file.create({
      data: {
        id: 'f',
        organizationId: ORG,
        uploadedById: MEMBER,
        name: 'a.png',
        originalName: 'a.png',
        mimeType: 'image/png',
        size: bytes.byteLength,
        storageType: 'LOCAL',
        storagePath: `${ORG}/a.png`,
        ...data,
      },
    });
  }

  it('finishes when nothing is left: the old shares go, and the locked old key stays', async () => {
    await page(newState());
    const answer = await finish();
    expect(answer.json()).toEqual({ success: true });
    const org = await theOrg();
    expect(org.contentUpgradedAt).not.toBeNull();
    expect(org.lockedOldKey).toBe(LOCKED_KEY.toString('base64'));
    expect(await db.retiredKeyShare.count()).toBe(0);
    expect(await db.workspaceKeyShare.count()).toBe(1);
    expect((await call('GET', 'upgrade')).json().data).toMatchObject({
      status: 'finished',
      remaining: null,
      unopened: [],
    });
    await vi.waitFor(async () =>
      expect(await db.auditLog.findFirst({ where: { action: 'E2EE_UPGRADE_FINISHED' } })).toEqual(
        expect.objectContaining({ userId: ADMIN, organizationId: ORG })
      )
    );
    expectError(await finish(), 'UPGRADE_NOT_RUNNING');
  });

  it('leaves each member without a share a way to get one', async () => {
    await finish();
    const pending = (await call('GET', 'pending-members')).json().data;
    expect(pending.map((m: { userId: string }) => m.userId)).toEqual([MEMBER]);
    const granted = await call('POST', 'key-shares', {
      targetUserId: MEMBER,
      version: 2,
      keyEpoch: 2,
      encryptedKey: randomBytes(60).toString('base64'),
      kemCiphertext: randomBytes(1120).toString('base64'),
      recipientKeyHash: createHash('sha256')
        .update(Buffer.from(KEY_OF_A_MEMBER, 'base64'))
        .digest('base64'),
    });
    expect(granted.statusCode).toBe(201);
  });

  it.each<[string, () => Promise<unknown>, string, boolean]>([
    ['PAGE', () => page({ yjsState: ldye('x') }), 'p', true],
    ['PAGE', () => page({ syncState: 'LEGACY', yjsLineage: null }), 'p', false],
    ['VERSION', () => page(newState()).then(() => oldVersion()), 'v', false],
    ['FILE', () => file(Buffer.from('readable')), 'f', true],
    ['FILE', () => file(sealedFile(), { encrypted: true }), 'f', false],
  ])('does not finish with a %s left', async (kind, given, itemId, exposed) => {
    await given();
    await expectNotFinished(await finish(), 'UPGRADE_ITEMS_LEFT', { kind, itemId, exposed });
  });

  it('does not finish for a browser with another key, or that did not check the old one', async () => {
    await expectNotFinished(await finish({ keyEpoch: 1 }), 'KEY_EPOCH_OUTDATED');
    await expectNotFinished(await finish({ keyEpoch: undefined }), 'KEY_EPOCH_OUTDATED');
    await expectNotFinished(
      await finish({ lockedOldKeyDigest: 'a'.repeat(64) }),
      'OLD_KEY_NOT_CHECKED'
    );
    await expectNotFinished(await finish({ lockedOldKeyDigest: undefined }), 'VALIDATION_ERROR');
    await db.workspaceKeyShare.deleteMany();
    await expectNotFinished(await finish(), 'WORKSPACE_KEY_NOT_HELD');
  });

  it('does not finish while old bytes of a file are in the storage', async () => {
    await file(Buffer.from('old'), {
      encrypted: true,
      keyEpoch: 2,
      contentPath: `${ORG}/b.png`,
      replacedPath: `${ORG}/a.png`,
    });
    const deletes = vi.spyOn(storage, 'delete').mockRejectedValue(new Error('disk'));
    await expectNotFinished(await finish(), 'STORAGE_FAILED');
    deletes.mockRestore();
    expect((await finish()).statusCode).toBe(200);
    expect(await storage.exists(`${ORG}/a.png`)).toBe(false);
  });

  it('never ends with an item that a submit at the same moment did not convert', async () => {
    for (let round = 0; round < 5; round++) {
      await db.page.deleteMany();
      await db.organization.update({ where: { id: ORG }, data: { contentUpgradedAt: null } });
      await page({ yjsState: ldye('x') });
      const digest = await digestOf('PAGE', 'p');
      const body = { digest, keyEpoch: 2, yjsState: envelope() };
      const [submitted, finished] = await Promise.all([
        call('PUT', 'upgrade/items/PAGE/p', body),
        finish(),
      ]);
      expect(submitted.statusCode).toBe(200);
      if (finished.statusCode !== 200) expectError(finished, 'UPGRADE_ITEMS_LEFT');
      expect((await thePage()).yjsFormat).toBe(2);
    }
  });

  it('takes no edit of the old format after the finish, also not on an empty page', async () => {
    const { storeDocument } =
      await import('../../src/modules/collaboration/collaboration.service.js');
    const old = { organizationId: ORG, pageId: 'p', lineage: LINEAGE, keyEpoch: 1 };
    await page();
    expect((await finish()).statusCode).toBe(200);
    const late = Buffer.from(ldye('late'));
    expect(await storeDocument({ ...old, format: 1 }, late, MEMBER)).toBe(false);
    expect(await thePage()).toMatchObject({ yjsState: null, yjsFormat: 2, yjsKeyEpoch: 2 });
  });

  describe('an item that no key opens', () => {
    it('may stay when a browser sealed it and an admin confirms it', async () => {
      await page(newState());
      const { htmlContent } = await oldVersion();
      expect((await confirm('VERSION', 'v')).statusCode).toBe(200);
      const { data } = (await call('GET', 'upgrade')).json();
      expect(data.unopened).toEqual([
        { kind: 'VERSION', itemId: 'v', reason: 'DOES_NOT_OPEN', createdAt: expect.any(String) },
      ]);
      expect((await finish()).statusCode).toBe(200);
      expect((await db.pageVersion.findFirstOrThrow()).htmlContent).toBe(htmlContent);
    });

    it('may be a file', async () => {
      const bytes = sealedFile();
      await file(bytes, { encrypted: true });
      expectError(await confirm('FILE', 'f', 'a'.repeat(64)), 'ITEM_CHANGED');
      expect((await confirm('FILE', 'f', sha256(bytes))).statusCode).toBe(200);
      expect((await finish()).statusCode).toBe(200);
    });

    it('may not stay when the server could still read it', async () => {
      await page({ yjsState: ldye('x') });
      expectError(await confirm('PAGE', 'p'), 'ITEM_EXPOSED');
      expect(await db.unopenedItem.count()).toBe(0);
    });

    it('is confirmed as it was: a changed item blocks the finish again', async () => {
      await page(newState());
      await oldVersion();
      await confirm('VERSION', 'v');
      await db.pageVersion.update({ where: { id: 'v' }, data: { htmlContent: sealedText() } });
      await expectNotFinished(await finish(), 'UPGRADE_ITEMS_LEFT', { kind: 'VERSION' });
      expectError(await confirm('VERSION', 'v', 'a'.repeat(64)), 'ITEM_CHANGED');
    });

    it('is off the list when it is converted after all', async () => {
      await page(newState());
      await oldVersion();
      await confirm('VERSION', 'v');
      const body = {
        digest: await digestOf('VERSION', 'v'),
        keyEpoch: 2,
        htmlContent: sealedText(),
      };
      expect((await call('PUT', 'upgrade/items/VERSION/v', body)).statusCode).toBe(200);
      expect(await db.unopenedItem.count()).toBe(0);
      expectError(await confirm('VERSION', 'v', 'a'.repeat(64)), 'ITEM_ALREADY_CONVERTED');
    });
  });

  describe('deleting a copy that fails', () => {
    it('takes the state of a page away, and keeps the page and its text', async () => {
      const htmlContent = sealedText();
      await page({ htmlContent, yjsState: ldye('damaged') });
      const digest = await digestOf('PAGE', 'p');
      expect((await remove('PAGE', 'p', { digest, part: 'state' })).statusCode).toBe(200);
      // A new live history: devices with the old one must not merge it
      expect(await thePage()).toMatchObject({
        htmlContent,
        yjsState: null,
        syncState: 'LEGACY',
        yjsLineage: null,
      });
      await vi.waitFor(async () =>
        expect(await db.auditLog.findFirst()).toMatchObject({
          action: 'E2EE_UPGRADE_ITEM_DELETED',
          resourceType: 'PAGE',
          resourceId: 'p',
          metadata: { part: 'state' },
        })
      );
      const body = {
        digest: await digestOf('PAGE', 'p'),
        keyEpoch: 2,
        htmlContent: sealedText(),
        yjsState: envelope(),
      };
      expect((await call('PUT', 'upgrade/items/PAGE/p', body)).statusCode).toBe(200);
      expect((await thePage()).syncState).toBe('SYNCED');
      expect((await finish()).statusCode).toBe(200);
    });

    it('takes the text of a live page away, and keeps its history', async () => {
      await page({ ...newState(), htmlContent: '<p>x</p>', plainContent: 'x' });
      const digest = await digestOf('PAGE', 'p');
      expect((await remove('PAGE', 'p', { digest, part: 'text' })).statusCode).toBe(200);
      expect(await thePage()).toMatchObject({
        htmlContent: null,
        plainContent: null,
        syncState: 'SYNCED',
        yjsLineage: LINEAGE,
      });
      expect((await finish()).statusCode).toBe(200);
    });

    it('ends the wait of a page for a choice, because one text is left', async () => {
      await page({
        syncState: 'NEEDS_CHOICE',
        yjsLineage: null,
        htmlContent: '<p>x</p>',
        yjsState: ldye('y'),
      });
      const digest = await digestOf('PAGE', 'p');
      await remove('PAGE', 'p', { digest, part: 'text' });
      expect((await thePage()).syncState).toBe('LEGACY');
    });

    it('keeps a version with one body, and deletes one that would be empty', async () => {
      await page(newState());
      await oldVersion({ yjsState: ldye('x') });
      const first = await digestOf('VERSION', 'v');
      await remove('VERSION', 'v', { digest: first, part: 'state' });
      expect(await db.pageVersion.findFirstOrThrow()).toMatchObject({ yjsState: null });
      const second = await digestOf('VERSION', 'v');
      await remove('VERSION', 'v', { digest: second, part: 'text' });
      expect(await db.pageVersion.count()).toBe(0);
      expect(await db.page.count()).toBe(1);
    });

    it('deletes a template, a saved copy and a file as a whole', async () => {
      await page(newState());
      const template = await db.template.create({
        data: { organizationId: ORG, name: 't', createdById: MEMBER, htmlContent: '<p>x</p>' },
      });
      const copy = await db.pageContentBackup.create({
        data: {
          organizationId: ORG,
          pageId: 'p',
          kind: 'DEVICE_COPY',
          reason: 'DEVICE_MERGE',
          payloadFormat: 'HTML_PLAIN',
          payload: new Uint8Array(Buffer.from('<p>x</p>')),
          contentHash: 'h',
          createdById: MEMBER,
        },
      });
      const bytes = Buffer.from('readable');
      await file(bytes);
      const query = async (kind: string, id: string) => ({ digest: await digestOf(kind, id) });
      const answers = [
        await remove('TEMPLATE', template.id, {
          ...(await query('TEMPLATE', template.id)),
          part: 'text',
        }),
        await remove('SAVED_COPY', copy.id, await query('SAVED_COPY', copy.id)),
        await remove('FILE', 'f', { digest: sha256(bytes) }),
      ];
      expect(answers.map((a) => a.statusCode)).toEqual([200, 200, 200]);
      expect(await storage.exists(`${ORG}/a.png`)).toBe(false);
      expect((await finish()).statusCode).toBe(200);
    });

    it('deletes a file whose bytes are not in the storage', async () => {
      await file(Buffer.from('x'));
      expectError(await remove('FILE', 'f', {}), 'ITEM_CHANGED');
      await storage.delete(`${ORG}/a.png`);
      expect((await remove('FILE', 'f', {})).statusCode).toBe(200);
      expect(await db.file.count()).toBe(0);
    });

    it('changes nothing for a stale digest, a wrong part or a converted item', async () => {
      await page({ yjsState: ldye('x') });
      const before = await thePage();
      const digest = await digestOf('PAGE', 'p');
      const stale = { digest: 'a'.repeat(64), part: 'state' };
      expectError(await remove('PAGE', 'p', stale), 'ITEM_CHANGED');
      expectError(await remove('PAGE', 'p', { digest }), 'ITEM_REFUSED');
      expectError(await remove('PAGE', 'p', { digest, part: 'text' }), 'ITEM_REFUSED');
      expectError(await remove('PAGE', 'p', { digest, part: 'all' }), 'VALIDATION_ERROR');
      expectError(await remove('PAGE', 'q', { digest, part: 'state' }), 'ITEM_NOT_FOUND');
      expect(await thePage()).toEqual(before);
      await db.page.update({ where: { id: 'p' }, data: newState() });
      expectError(await remove('PAGE', 'p', { digest, part: 'state' }), 'ITEM_ALREADY_CONVERTED');
    });
  });
});
