/**
 * The rules for every writer of page content, for each page state, on PostgreSQL
 * (LD-32.1). Skipped unless WRITER_RULES_TEST_DATABASE_URL names a test database. It
 * works in its own schema with a test prefix and drops only that.
 *
 *   WRITER_RULES_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test writer-rules.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type * as EncryptionService from '../../src/modules/encryption/encryption.service.js';

const databaseUrl = process.env.WRITER_RULES_TEST_DATABASE_URL;
const PREFIX = 't32_';
const SCHEMA = `${PREFIX}writers_${process.pid}`;
const WRITER = 'u-writer';
const VIEWER = 'u-viewer';
const MAX_PENDING = 3;
const MAX_BYTES = 2000;

const sealedForm = (text: string) => Buffer.from(`\x01${text}`).toString('base64');
const SEALED = sealedForm('ciphertext of an incoming body, long enough');
const STATE = new Uint8Array([9, 8, 7, 6]);

describe.skipIf(!databaseUrl)('writers of page content on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let service: typeof EncryptionService;
  const tokens: Record<string, string> = {};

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
    vi.stubEnv('INCOMING_COPY_MAX_PENDING', String(MAX_PENDING));
    vi.stubEnv('INCOMING_COPY_MAX_BYTES', String(MAX_BYTES));
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    service = await import('../../src/modules/encryption/encryption.service.js');
    app = await buildApp();
    await app.ready();

    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();

    for (const id of [WRITER, VIEWER]) {
      await db.user.create({
        data: { id, email: `${id}@example.com`, name: id, emailVerified: true },
      });
      tokens[id] = (await createSession({ userId: id })).token;
    }
    for (const [id, isEncrypted] of [
      ['plain', false],
      ['sealed', true],
      ['purge', false],
    ] as const) {
      await db.organization.create({
        data: {
          id,
          name: id,
          slug: id,
          isEncrypted,
          ...(id === 'purge' && { encryptionDisabledAt: new Date(0) }),
        },
      });
      for (const userId of [WRITER, VIEWER]) {
        await db.organizationMember.create({
          data: { organizationId: id, userId, role: userId === WRITER ? 'OWNER' : 'MEMBER' },
        });
      }
    }
  }, 120_000);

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

  const send = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, user = WRITER) =>
    app.inject({
      method,
      url: `/api/v1/organizations/${url}`,
      cookies: { session_token: tokens[user]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });

  /** One page in each state, in each workspace, made again before each test. */
  const PAGE = 'page-w';
  let org: string;
  const patch = (payload: object, user = WRITER) =>
    send('PATCH', `${org}/pages/${PAGE}`, payload, user);
  const page = () => db.page.findUniqueOrThrow({ where: { id: PAGE } });
  const copies = () => db.pageContentBackup.findMany({ where: { pageId: PAGE } });
  /** The columns that hold the body, as the database sees them. */
  async function bodyColumns() {
    const { rows } = await sql.query(
      `SELECT "contentRevision", "syncState", "yjsLineage", "title",
         md5(coalesce("htmlContent", 'NULL')) AS html, "plainContent",
         md5(coalesce(encode("yjsState", 'hex'), 'NULL')) AS state
       FROM "${SCHEMA}"."Page" WHERE id = $1`,
      [PAGE]
    );
    return rows[0];
  }

  async function makePage(data: Record<string, unknown> = {}) {
    await db.page.deleteMany();
    await db.page.create({
      data: {
        id: PAGE,
        organizationId: org,
        createdById: WRITER,
        title: 'Plan',
        htmlContent: org === 'sealed' ? sealedForm('the derived copy of the body') : '<p>Copy</p>',
        plainContent: org === 'sealed' ? null : 'Copy',
        yjsState: STATE,
        contentRevision: 4,
        syncState: 'SYNCED',
        yjsLineage: 'L1',
        ...data,
      },
    });
  }

  describe.each([['plain'], ['sealed']])('in the %s workspace', (kind) => {
    const sealed = kind === 'sealed';
    const text = sealed ? SEALED : '<p>From outside</p>';
    const derivedText = sealed ? sealedForm('a newer derived copy of the body') : '<p>Newer</p>';
    beforeEach(async () => {
      org = kind;
      await makePage();
    });

    describe('a derived save', () => {
      const derived = (extra: object = {}) =>
        patch({ htmlContent: derivedText, derived: true, yjsLineage: 'L1', ...extra });

      it('stores the copy, keeps the revision, the state and the lineage, and makes no copy', async () => {
        const before = await bodyColumns();

        const response = await derived();

        expect(response.statusCode, response.body).toBe(200);
        const after = await bodyColumns();
        expect(after).toMatchObject({
          contentRevision: 4,
          state: before.state,
          syncState: 'SYNCED',
          yjsLineage: 'L1',
        });
        expect((await page()).htmlContent).toBe(derivedText);
        expect(await copies()).toEqual([]);
      });

      it('ignores a revision that no longer matches: every client derives from one document', async () => {
        expect((await derived({ expectedRevision: 1 })).statusCode).toBe(200);
      });

      it('is refused with the lineage of another history, and writes nothing', async () => {
        const before = await bodyColumns();

        const response = await derived({ yjsLineage: 'L0' });

        expect(response.statusCode).toBe(409);
        expect(response.json().error.code).toBe('PAGE_NOT_SYNCED');
        expect(await bodyColumns()).toEqual(before);
      });

      it.each([
        ['no lineage', { yjsLineage: undefined }],
        ['a title beside it', { title: 'Other' }],
        ['a conversion', { fromYjs: true }],
      ])('is refused with %s', async (_name, extra) => {
        const before = await bodyColumns();

        expect((await derived(extra)).statusCode).toBe(400);
        expect(await bodyColumns()).toEqual(before);
      });

      it('is refused for a member who can only view, first of all checks', async () => {
        await db.pagePermission.create({
          data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
        });
        const before = await bodyColumns();

        const response = await patch(
          { htmlContent: derivedText, derived: true, yjsLineage: 'L1', expectedRevision: 0 },
          VIEWER
        );

        expect(response.statusCode).toBe(403);
        expect(await bodyColumns()).toEqual(before);
      });

      it.each([
        ['LEGACY', 'LEGACY'],
        ['a page that waits for a choice', 'NEEDS_CHOICE'],
      ])('is refused for %s: revision first, then the state', async (_name, syncState) => {
        await makePage({ syncState, yjsLineage: null });
        const before = await bodyColumns();

        const matching = await derived({ expectedRevision: 4 });
        const stale = await derived({ expectedRevision: 3 });
        const none = await derived();

        expect([matching.statusCode, matching.json().error.code]).toEqual([409, 'PAGE_NOT_SYNCED']);
        expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'CONTENT_CHANGED']);
        expect([none.statusCode, none.json().error.code]).toEqual([428, 'REVISION_REQUIRED']);
        expect(await bodyColumns()).toEqual(before);
      });
    });

    describe('a save of the body that is not derived', () => {
      it('keeps the text as a pending incoming copy and changes nothing in the page', async () => {
        const before = await bodyColumns();

        const response = await patch({ htmlContent: text, expectedRevision: 4, title: 'Other' });

        expect(response.statusCode, response.body).toBe(202);
        expect(response.json().data).toMatchObject({
          code: 'STORED_AS_INCOMING_COPY',
          page: { id: PAGE, title: 'Plan', contentRevision: 4 },
        });
        expect(await bodyColumns()).toEqual(before);
        const [row, ...others] = await copies();
        expect(others).toEqual([]);
        expect(row).toMatchObject({
          kind: 'INCOMING_HTML',
          reason: 'EXTERNAL_WRITE',
          pending: true,
          organizationId: org,
          createdById: WRITER,
          payloadFormat: sealed ? 'HTML_ENVELOPE' : 'HTML_PLAIN',
        });
        expect(Buffer.from(row!.payload).toString('utf8')).toBe(text);
      });

      it('stores one copy for the same text sent twice', async () => {
        await patch({ htmlContent: text, expectedRevision: 4 });
        const again = await patch({ htmlContent: text, expectedRevision: 4 });

        expect(again.statusCode).toBe(202);
        expect(await copies()).toHaveLength(1);
      });

      it('makes the same text wait again after it was settled', async () => {
        await patch({ htmlContent: text, expectedRevision: 4 });
        await db.pageContentBackup.updateMany({
          where: { pageId: PAGE },
          data: { pending: false },
        });

        await patch({ htmlContent: text, expectedRevision: 4 });

        expect(await copies()).toMatchObject([{ pending: true }]);
      });

      it.each([
        ['a stale revision', { expectedRevision: 3 }, 409, 'CONTENT_CHANGED'],
        ['no revision over text', {}, 428, 'REVISION_REQUIRED'],
        ['a conversion', { expectedRevision: 4, fromYjs: true }, 409, 'CONTENT_CHANGED'],
      ])('is refused with %s, and stores nothing', async (_name, extra, status, code) => {
        const before = await bodyColumns();

        const response = await patch({ htmlContent: text, ...extra });

        expect([response.statusCode, response.json().error.code]).toEqual([status, code]);
        expect(await bodyColumns()).toEqual(before);
        expect(await copies()).toEqual([]);
      });

      it('is refused for a member who can only view, whatever the revision', async () => {
        await db.pagePermission.create({
          data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
        });

        const response = await patch({ htmlContent: text, expectedRevision: 0 }, VIEWER);

        expect(response.statusCode).toBe(403);
        expect(await copies()).toEqual([]);
      });

      it('is refused after the page was adopted again: its revision moved', async () => {
        await db.page.update({ where: { id: PAGE }, data: { contentRevision: 5 } });

        const response = await patch({ htmlContent: text, expectedRevision: 4 });

        expect(response.statusCode).toBe(409);
        expect(await copies()).toEqual([]);
      });

      it('is accepted with no revision only over an empty copy', async () => {
        await makePage({ htmlContent: '<p></p>', plainContent: '', yjsState: null });

        expect((await patch({ htmlContent: text })).statusCode).toBe(202);
      });
    });

    it('refuses a text over the size limit, with our check and not the server limit', async () => {
      const big = sealed ? sealedForm('x'.repeat(MAX_BYTES)) : `<p>${'x'.repeat(MAX_BYTES)}</p>`;

      const response = await patch({ htmlContent: big, expectedRevision: 4 });

      expect(response.statusCode).toBe(413);
      expect(response.json().error.code).toBe('INCOMING_COPY_TOO_LARGE');
      expect(await copies()).toEqual([]);
    });

    it('refuses more pending copies than the limit, and answers a repeat as stored', async () => {
      const texts = Array.from({ length: MAX_PENDING + 1 }, (_, i) =>
        sealed ? sealedForm(`incoming body number ${i}, long enough`) : `<p>Body ${i}</p>`
      );
      for (const body of texts.slice(0, MAX_PENDING)) {
        expect((await patch({ htmlContent: body, expectedRevision: 4 })).statusCode).toBe(202);
      }

      const over = await patch({ htmlContent: texts[MAX_PENDING], expectedRevision: 4 });
      const repeat = await patch({ htmlContent: texts[0], expectedRevision: 4 });

      expect([over.statusCode, over.json().error.code]).toEqual([409, 'TOO_MANY_INCOMING_COPIES']);
      expect(repeat.statusCode).toBe(202);
      expect(await copies()).toHaveLength(MAX_PENDING);
    });

    it('keeps the limit when requests come at the same time', async () => {
      const answers = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          patch({
            htmlContent: sealed
              ? sealedForm(`concurrent body number ${i}, long enough`)
              : `<p>Concurrent ${i}</p>`,
            expectedRevision: 4,
          })
        )
      );

      expect(answers.filter((r) => r.statusCode === 202)).toHaveLength(MAX_PENDING);
      expect(answers.filter((r) => r.statusCode === 409)).toHaveLength(8 - MAX_PENDING);
      expect(await copies()).toHaveLength(MAX_PENDING);
    });

    describe('versions', () => {
      const versions = () => `${kind}/pages/${PAGE}/versions`;

      it('makes a version from the stored state and the derived copy', async () => {
        const response = await send('POST', versions());

        expect(response.statusCode, response.body).toBe(201);
        const [version] = await db.pageVersion.findMany({ where: { pageId: PAGE } });
        expect(version).toMatchObject({ htmlContent: (await page()).htmlContent });
        expect(Buffer.from(version!.yjsState!)).toEqual(Buffer.from(STATE));
      });

      it.each([
        ['with saved text', { htmlContent: '<p>Old</p>' }, { expectedRevision: 4 }],
        ['with no saved text', { htmlContent: null }, { expectedRevision: 4 }],
        ['with no revision', { htmlContent: '<p>Old</p>' }, {}],
      ])('refuses a restore of a version %s and writes nothing', async (_n, version, payload) => {
        const made = await db.pageVersion.create({
          data: { pageId: PAGE, version: 1, title: 'Old', createdById: WRITER, ...version },
        });
        const before = await bodyColumns();

        const response = await send('POST', `${versions()}/${made.id}/restore`, payload);

        expect(response.statusCode, response.body).toBe(409);
        expect(response.json().error).toMatchObject({
          code: 'RESTORE_IN_BROWSER',
          details: { syncState: 'SYNCED' },
        });
        expect(await bodyColumns()).toEqual(before);
        expect(await db.pageVersion.count({ where: { pageId: PAGE } })).toBe(1);
      });

      it('still restores a page that waits for a choice, as for LEGACY', async () => {
        await makePage({ syncState: 'NEEDS_CHOICE', yjsLineage: null });
        const made = await db.pageVersion.create({
          data: {
            pageId: PAGE,
            version: 1,
            title: 'Old',
            createdById: WRITER,
            htmlContent: sealed
              ? sealedForm('an older body of the page, long enough')
              : '<p>Old</p>',
          },
        });

        const response = await send('POST', `${versions()}/${made.id}/restore`, {
          expectedRevision: 4,
        });

        expect(response.statusCode, response.body).toBe(200);
      });
    });

    describe('duplicate', () => {
      const duplicate = () => send('POST', `${kind}/pages/${PAGE}/duplicate`);

      it('gives a SYNCED page a copy that is SYNCED with a lineage of its own', async () => {
        const response = await duplicate();

        expect(response.statusCode, response.body).toBe(201);
        const copy = await db.page.findUniqueOrThrow({
          where: { id: response.json().data.page.id },
        });
        expect(copy).toMatchObject({
          syncState: 'SYNCED',
          htmlContent: (await page()).htmlContent,
        });
        expect(copy.yjsLineage).toBeTruthy();
        expect(copy.yjsLineage).not.toBe('L1');
        expect(Buffer.from(copy.yjsState!)).toEqual(Buffer.from(STATE));
      });

      it.each([
        ['LEGACY', 'LEGACY'],
        ['NEEDS_CHOICE', 'NEEDS_CHOICE'],
      ])('keeps a %s page %s, with no lineage', async (state, expected) => {
        await makePage({ syncState: state, yjsLineage: null });

        const response = await duplicate();

        const copy = await db.page.findUniqueOrThrow({
          where: { id: response.json().data.page.id },
        });
        expect(copy).toMatchObject({ syncState: expected, yjsLineage: null });
      });
    });
  });

  describe('in a workspace with encryption', () => {
    beforeEach(async () => {
      org = 'sealed';
      await makePage();
    });

    it.each([
      ['an incoming copy', { htmlContent: '<p>Readable</p>', expectedRevision: 4 }],
      ['a derived save', { htmlContent: '<p>Readable</p>', derived: true, yjsLineage: 'L1' }],
    ])('refuses readable text for %s and stores nothing', async (_name, payload) => {
      const before = await bodyColumns();

      const response = await patch(payload);

      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('CONTENT_NOT_ENCRYPTED');
      expect(await bodyColumns()).toEqual(before);
      expect(await copies()).toEqual([]);
    });
  });

  describe('a body save of a LEGACY page', () => {
    beforeEach(async () => {
      org = 'plain';
      await makePage({ syncState: 'LEGACY', yjsLineage: null });
    });

    it('is stored with the revision, as before', async () => {
      const response = await patch({ htmlContent: '<p>Typed</p>', expectedRevision: 4 });

      expect(response.statusCode, response.body).toBe(200);
      expect(await page()).toMatchObject({ htmlContent: '<p>Typed</p>', contentRevision: 5 });
      expect(await copies()).toEqual([]);
    });

    it('with no revision, an empty one that is SYNCED now takes the text as an incoming copy', async () => {
      await makePage({ htmlContent: '', plainContent: '', yjsState: null });

      const response = await patch({ htmlContent: '<p>Late</p>' });

      // The page is SYNCED now: the text waits, and the page stays as it was
      expect(response.statusCode).toBe(202);
      expect((await page()).htmlContent).toBe('');
    });
  });

  describe('the purge after encryption was switched off', () => {
    it('resets the sync state, and deletes only the copies that are ciphertext', async () => {
      org = 'purge';
      await makePage({ htmlContent: sealedForm('the derived copy of the body') });
      const row = (hash: string, payloadFormat: 'HTML_ENVELOPE' | 'HTML_PLAIN' | 'YJS_LDYE') => ({
        organizationId: org,
        pageId: PAGE,
        kind: 'INCOMING_HTML' as const,
        reason: 'EXTERNAL_WRITE' as const,
        payloadFormat,
        payload: Buffer.from('x'),
        contentHash: hash,
        pending: true,
        createdById: WRITER,
      });
      await db.pageContentBackup.createMany({
        data: [row('a', 'HTML_ENVELOPE'), row('b', 'HTML_PLAIN'), row('c', 'YJS_LDYE')],
      });

      await expect(service.purgeEncryptedData(org)).resolves.toBe(true);

      expect(await page()).toMatchObject({
        syncState: 'LEGACY',
        yjsLineage: null,
        htmlContent: null,
        contentRevision: 6,
      });
      expect((await copies()).map((c) => c.payloadFormat).sort()).toEqual([
        'HTML_PLAIN',
        'YJS_LDYE',
      ]);
    });
  });
});
