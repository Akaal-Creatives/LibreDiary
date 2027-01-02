/**
 * LD-25.3 on PostgreSQL: the browser reads an item that is not converted and gives it back
 * sealed. Skipped unless UPGRADE_TEST_DATABASE_URL names a test database. It works in its own
 * schema with a test prefix and drops only that.
 *
 *   UPGRADE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test upgrade-convert.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { ENTRY_KIND_SNAPSHOT, ENTRY_VERSION, ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type * as YjsEncrypt from '../../src/modules/collaboration/yjs-encrypt.js';

const databaseUrl = process.env.UPGRADE_TEST_DATABASE_URL;
const PREFIX = 't253_';
const SCHEMA = `${PREFIX}convert_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const OTHER = 'org-2';
const ADMIN = 'u-admin';
const MEMBER = 'u-member';
const LINEAGE = 'lineage-1';
const LONG_AGO = new Date('2026-01-01T00:00:00Z');

const sealedBytes = (size = 40) => Buffer.concat([Buffer.from([1]), randomBytes(size)]);
const sealedText = () => sealedBytes().toString('base64');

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

describe.skipIf(!databaseUrl)('converting the items of a workspace', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let crypt: typeof YjsEncrypt;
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
    vi.stubEnv('E2EE_UPGRADE_ENABLED', 'true');
    vi.stubEnv('E2EE_ENTRY_MAX_BYTES', '2000');
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    crypt = await import('../../src/modules/collaboration/yjs-encrypt.js');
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
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(async () => {
    await db.organization.deleteMany();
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

  const base = `/api/v1/encryption/workspace/${ORG}/upgrade/items`;
  const call = (method: 'GET' | 'PUT', path: string, payload?: object, userId = ADMIN) =>
    app.inject({
      method,
      url: `${base}${path}`,
      cookies: { session_token: tokens[userId]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });
  const read = async (kind: string, id: string) => {
    const answer = await call('GET', `/${kind}/${id}`);
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    return answer.json().data;
  };
  /** Read the item, and send it back with these bodies. */
  const convert = async (kind: string, id: string, bodies: object) => {
    const { digest } = await read(kind, id);
    return call('PUT', `/${kind}/${id}`, { digest, keyEpoch: 2, ...bodies });
  };
  const page = (data: Partial<Prisma.PageUncheckedCreateInput> = {}) =>
    db.page.create({
      data: { id: 'p', organizationId: ORG, createdById: MEMBER, updatedAt: LONG_AGO, ...data },
    });
  const thePage = () => db.page.findUniqueOrThrow({ where: { id: 'p' } });
  const ldye = (text: string, org = ORG) =>
    new Uint8Array(crypt.encryptYjsState(readableState(text), org));
  const expectError = (answer: { statusCode: number; json(): unknown }, code: string) =>
    expect(answer.json()).toMatchObject({ success: false, error: { code } });

  it('reads a page in the trash: the text as stored, the state without the server key', async () => {
    const htmlContent = sealedText();
    await page({ htmlContent, yjsState: ldye('secret'), trashedAt: new Date() });
    expect((await call('GET', '?kind=PAGE')).json().data.items).toEqual([
      { id: 'p', exposed: true },
    ]);
    const item = await read('PAGE', 'p');
    expect(item).toMatchObject({ htmlContent, htmlKeyEpoch: 1, yjsFormat: 1, syncState: 'LEGACY' });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(item.yjsState, 'base64'));
    expect(doc.getMap('annotations').get('note')).toBe('secret');
  });

  it('says so when the server cannot open the state under its own key', async () => {
    await page({ yjsState: ldye('x', OTHER) });
    expect(await read('PAGE', 'p')).toMatchObject({ yjsState: null, stateUnreadable: true });
    // The browser cannot give back what it did not get
    expectError(await convert('PAGE', 'p', {}), 'ITEM_REFUSED');
  });

  describe('a page', () => {
    it('becomes live with sealed bodies, and the old ones are gone', async () => {
      await page({
        htmlContent: '<p>plain</p>',
        plainContent: 'plain',
        yjsState: ldye('old'),
        contentRevision: 4,
      });
      const bodies = { htmlContent: sealedText(), yjsState: envelope() };
      expect((await convert('PAGE', 'p', bodies)).statusCode).toBe(200);
      const after = await thePage();
      expect(after).toMatchObject({
        htmlContent: bodies.htmlContent,
        htmlKeyEpoch: 2,
        yjsFormat: 2,
        yjsKeyEpoch: 2,
        plainContent: null,
        syncState: 'SYNCED',
        contentRevision: 5,
        // The upgrade is no edit
        updatedAt: LONG_AGO,
      });
      expect(Buffer.from(after.yjsState!).toString('base64')).toBe(bodies.yjsState);
      expect(after.yjsLineage).not.toBeNull();
      expect((await call('GET', '?kind=PAGE')).json().data.items).toEqual([]);
      expectError(await call('GET', '/PAGE/p'), 'ITEM_ALREADY_CONVERTED');
    });

    it('that is live keeps its history, so that copies on devices still fit', async () => {
      await page({ syncState: 'SYNCED', yjsLineage: LINEAGE, yjsState: ldye('old') });
      expect((await convert('PAGE', 'p', { yjsState: envelope() })).statusCode).toBe(200);
      expect(await thePage()).toMatchObject({ syncState: 'SYNCED', yjsLineage: LINEAGE });
    });

    it('with no content becomes live', async () => {
      await page();
      expect((await convert('PAGE', 'p', {})).statusCode).toBe(200);
      expect(await thePage()).toMatchObject({ syncState: 'SYNCED', yjsState: null });
    });

    it.each(['LEGACY', 'NEEDS_CHOICE'] as const)(
      'whose bodies differ keeps both, and waits for a choice (%s)',
      async (syncState) => {
        await page({ syncState, htmlContent: sealedText(), yjsState: ldye('other') });
        const needsChoice = syncState === 'LEGACY' ? { needsChoice: true } : {};
        const bodies = { htmlContent: sealedText(), yjsState: envelope(), ...needsChoice };
        expect((await convert('PAGE', 'p', bodies)).statusCode).toBe(200);
        expect(await thePage()).toMatchObject({
          syncState: 'NEEDS_CHOICE',
          yjsLineage: null,
          htmlContent: bodies.htmlContent,
          yjsFormat: 2,
        });
      }
    );

    it('with an edit in the memory of the server is read again first', async () => {
      const { getHocuspocusServer } = await import('../../src/modules/collaboration/hocuspocus.js');
      await db.organization.update({
        where: { id: ORG },
        data: { contentFormat: 1, contentUpgradeStartedAt: null },
      });
      await page({ syncState: 'SYNCED', yjsLineage: LINEAGE, yjsState: ldye('old') });
      const open = await getHocuspocusServer().openDirectConnection(`${ORG}/p/${LINEAGE}`, {
        userId: MEMBER,
      });
      await db.organization.update({
        where: { id: ORG },
        data: { contentFormat: 2, contentUpgradeStartedAt: new Date() },
      });
      const { digest } = await read('PAGE', 'p');
      await open.transact((doc) => void doc.getMap('annotations').set('late', 'edit'));
      const body = { digest, keyEpoch: 2, yjsState: envelope() };
      expectError(await call('PUT', '/PAGE/p', body), 'ITEM_CHANGED');
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Buffer.from((await read('PAGE', 'p')).yjsState, 'base64'));
      expect(doc.getMap('annotations').get('late')).toBe('edit');
      expect((await convert('PAGE', 'p', { yjsState: envelope() })).statusCode).toBe(200);
      // The document that is still open must not write over the sealed state
      await open.transact((d) => void d.getMap('annotations').set('later', 'edit'));
      await open.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await thePage()).toMatchObject({ yjsFormat: 2, yjsKeyEpoch: 2 });
    });
  });

  it.each(['VERSION', 'TEMPLATE'])(
    'converts a %s, and marks the text that is shown',
    async (kind) => {
      await page({ trashedAt: new Date() });
      const bodies = { htmlContent: sealedText(), yjsState: ldye('old'), createdById: MEMBER };
      const row =
        kind === 'VERSION'
          ? await db.pageVersion.create({
              data: { pageId: 'p', version: 1, title: 'v', ...bodies },
            })
          : await db.template.create({ data: { organizationId: ORG, name: 't', ...bodies } });
      const sent = { htmlContent: sealedText(), yjsState: envelope(), savedTextIsBody: true };
      expect((await convert(kind, row.id, sent)).statusCode).toBe(200);
      const after =
        kind === 'VERSION' ? await db.pageVersion.findFirst() : await db.template.findFirst();
      expect(after).toMatchObject({
        htmlContent: sent.htmlContent,
        savedTextIsBody: true,
        htmlKeyEpoch: 2,
        yjsFormat: 2,
        yjsKeyEpoch: 2,
      });
    }
  );

  it.each([
    ['HTML_PLAIN', 'HTML_ENVELOPE'],
    ['HTML_ENVELOPE', 'HTML_ENVELOPE'],
    ['YJS_PLAIN', 'YJS_CLIENT_ENCRYPTED'],
    ['YJS_LDYE', 'YJS_CLIENT_ENCRYPTED'],
    ['YJS_CLIENT_ENCRYPTED', 'YJS_CLIENT_ENCRYPTED'],
  ] as const)('converts a private saved copy from %s to %s', async (from, to) => {
    await page();
    const payloads = {
      HTML_PLAIN: new Uint8Array(Buffer.from('<p>copy</p>')),
      HTML_ENVELOPE: new Uint8Array(Buffer.from(sealedText())),
      YJS_PLAIN: new Uint8Array(readableState('copy')),
      YJS_LDYE: ldye('copy'),
      YJS_CLIENT_ENCRYPTED: new Uint8Array(sealedBytes()),
    };
    const { id } = await db.pageContentBackup.create({
      data: {
        organizationId: ORG,
        pageId: 'p',
        kind: 'DEVICE_COPY',
        reason: 'DEVICE_MERGE',
        payloadFormat: from,
        payload: payloads[from],
        contentHash: 'hash-of-the-content',
        createdById: MEMBER,
      },
    });
    const isText = from.startsWith('HTML');
    const item = await read('SAVED_COPY', id);
    expect(item.payloadFormat).toBe(from);
    expect(item[isText ? 'yjsState' : 'htmlContent']).toBeNull();
    const sent = isText
      ? { htmlContent: sealedText() }
      : { yjsState: sealedBytes().toString('base64') };
    expect((await convert('SAVED_COPY', id, sent)).statusCode).toBe(200);
    const after = await db.pageContentBackup.findUniqueOrThrow({ where: { id } });
    expect(after).toMatchObject({ payloadFormat: to, keyEpoch: 2 });
    const stored = Buffer.from(after.payload);
    expect(isText ? stored.toString() : stored.toString('base64')).toBe(
      isText ? sent.htmlContent : sent.yjsState
    );
    // The hash of a readable payload does not stay
    const wasSealed = from === 'HTML_ENVELOPE' || from === 'YJS_CLIENT_ENCRYPTED';
    expect(after.contentHash === 'hash-of-the-content').toBe(wasSealed);
  });

  it.each<[string, Partial<Prisma.PageUncheckedCreateInput>, () => object, string]>([
    [
      'readable text',
      {},
      () => ({ htmlContent: '<p>x</p>', yjsState: envelope() }),
      'ITEM_REFUSED',
    ],
    [
      'a readable state',
      {},
      () => ({ yjsState: readableState('x').toString('base64') }),
      'ITEM_REFUSED',
    ],
    [
      'no saved text',
      { htmlContent: '<p>x</p>' },
      () => ({ yjsState: envelope() }),
      'ITEM_REFUSED',
    ],
    [
      'a text with no state',
      { htmlContent: '<p>x</p>' },
      () => ({ htmlContent: sealedText() }),
      'ITEM_REFUSED',
    ],
    [
      'a choice with one body',
      {},
      () => ({ yjsState: envelope(), needsChoice: true }),
      'ITEM_REFUSED',
    ],
    [
      'a choice on a live page',
      { syncState: 'SYNCED' },
      () => ({ htmlContent: sealedText(), yjsState: envelope(), needsChoice: true }),
      'ITEM_REFUSED',
    ],
    [
      'the mark of a version',
      {},
      () => ({ htmlContent: sealedText(), yjsState: envelope(), savedTextIsBody: true }),
      'ITEM_REFUSED',
    ],
    ['an entry over the limit', {}, () => ({ yjsState: envelope(2001) }), 'ITEM_TOO_LARGE'],
    ['the old key', {}, () => ({ yjsState: envelope(), keyEpoch: 1 }), 'KEY_EPOCH_OUTDATED'],
    [
      'no number of a key',
      {},
      () => ({ yjsState: envelope(), keyEpoch: undefined }),
      'KEY_EPOCH_OUTDATED',
    ],
    [
      'another digest',
      {},
      () => ({ yjsState: envelope(), digest: 'a'.repeat(64) }),
      'ITEM_CHANGED',
    ],
    ['an unknown field', {}, () => ({ yjsState: envelope(), html: 'x' }), 'VALIDATION_ERROR'],
    ['a state that is not base64', {}, () => ({ yjsState: '***' }), 'VALIDATION_ERROR'],
  ])('changes nothing for %s', async (_name, data, bodies, code) => {
    await page({ yjsState: ldye('old'), ...data });
    const before = await thePage();
    expectError(await convert('PAGE', 'p', bodies()), code);
    expect(await thePage()).toEqual(before);
  });

  it('stores one of two submits of the same item', async () => {
    await page({ yjsState: ldye('old') });
    const { digest } = await read('PAGE', 'p');
    const sent = [envelope(), envelope()];
    const answers = await Promise.all(
      sent.map((yjsState) => call('PUT', '/PAGE/p', { digest, keyEpoch: 2, yjsState }))
    );
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 409]);
    const winner = sent[answers.findIndex((a) => a.statusCode === 200)];
    expect(Buffer.from((await thePage()).yjsState!).toString('base64')).toBe(winner);
  });

  it('gives nothing to an admin who does not hold the present key, and takes nothing', async () => {
    await page({ yjsState: ldye('old') });
    const before = await thePage();
    const { digest } = await read('PAGE', 'p');
    const body = { digest, keyEpoch: 2, yjsState: envelope() };
    for (const change of [
      () => db.workspaceKeyShare.updateMany({ data: { keyEpoch: 1 } }),
      () => db.workspaceKeyShare.deleteMany(),
    ]) {
      await change();
      for (const answer of [
        await call('GET', '?kind=PAGE'),
        await call('GET', '?kind=FILE'),
        await call('GET', '/PAGE/p'),
        await call('PUT', '/PAGE/p', body),
      ]) {
        expect(answer.statusCode).toBe(409);
        expectError(answer, 'WORKSPACE_KEY_NOT_HELD');
      }
    }
    expect(await thePage()).toEqual(before);
  });

  it('gives nothing to a member, of another workspace, or outside an upgrade', async () => {
    await page({ organizationId: OTHER, yjsState: ldye('old') });
    expectError(await call('GET', '/PAGE/p'), 'ITEM_NOT_FOUND');
    await db.page.update({ where: { id: 'p' }, data: { organizationId: ORG } });
    for (const path of ['?kind=PAGE', '/PAGE/p']) {
      expect((await call('GET', path, undefined, MEMBER)).statusCode).toBe(403);
    }
    const body = { digest: 'a'.repeat(64), keyEpoch: 2, yjsState: envelope() };
    expect((await call('PUT', '/PAGE/p', body, MEMBER)).statusCode).toBe(403);
    for (const data of [
      { contentUpgradedAt: new Date() },
      { contentUpgradedAt: null, contentUpgradeStartedAt: null },
    ]) {
      await db.organization.update({ where: { id: ORG }, data });
      for (const path of ['?kind=PAGE', '/PAGE/p']) {
        expectError(await call('GET', path), 'UPGRADE_NOT_RUNNING');
      }
      expectError(await call('PUT', '/PAGE/p', body), 'UPGRADE_NOT_RUNNING');
    }
    expectError(await call('GET', '/FILE/p'), 'VALIDATION_ERROR');
    expectError(await call('GET', '?kind=OTHER'), 'VALIDATION_ERROR');
  });
});
