/**
 * Content format 2 on PostgreSQL: the additive schema step over a database with content,
 * the conditions of each load and store, and the answers of the routes. Skipped unless
 * CONTENT_FORMAT_TEST_DATABASE_URL names a test database. It works in its own schema with a
 * test prefix and drops only that.
 *
 *   CONTENT_FORMAT_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test content-format.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import * as Y from 'yjs';
import { ENTRY_KIND_SNAPSHOT, ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { openSyncEntry, sealSyncEntry } from '@librediary/shared/crypto';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type * as CollaborationService from '../../src/modules/collaboration/collaboration.service.js';
import type * as EncryptionService from '../../src/modules/encryption/encryption.service.js';

const databaseUrl = process.env.CONTENT_FORMAT_TEST_DATABASE_URL;
const PREFIX = 't22_';
const SCHEMA = `${PREFIX}format_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const USER = 'u-owner';
const PAGE = 'page-1';
const LINEAGE = 'lineage-1';
const STATE = new Uint8Array([1, 2, 3, 4]);
const NEXT = Buffer.from([5, 6, 7, 8]);
const TABLES = ['Organization', 'Page', 'PageVersion', 'Template'];

/** The schema as it was before this change. */
function previousSchema(): string {
  const schema = readFileSync(join(SERVER_DIR, 'prisma/schema.prisma'), 'utf8');
  const previous = schema.replace(/^ *(contentFormat|yjsFormat) +Int.*\n/gm, '');
  if (schema.split('\n').length - previous.split('\n').length !== TABLES.length) {
    throw new Error('The schema does not have the four format columns');
  }
  return previous;
}

describe.skipIf(!databaseUrl)('content format on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let token: string;
  let service: typeof CollaborationService;
  let encryption: typeof EncryptionService;

  function push(url: string, schemaFile?: string) {
    const schema = schemaFile ? ['--schema', schemaFile] : [];
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push', ...schema], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });
  }

  const migrate = () =>
    sql.query(readFileSync(join(SERVER_DIR, 'prisma/migrations/016_content_format.sql'), 'utf8'));

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    const dir = mkdtempSync(join(tmpdir(), PREFIX));
    try {
      writeFileSync(join(dir, 'schema.prisma'), previousSchema());
      push(url.toString(), join(dir, 'schema.prisma'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`SET search_path TO "${SCHEMA}"`);
    await sql.query(
      `INSERT INTO "User"(id,email,name,"emailVerified","updatedAt")
       VALUES ('${USER}','o@example.com','Owner',true,now());
       INSERT INTO "Organization"(id,name,slug,"isEncrypted","updatedAt")
       VALUES ('org-1','org-1','org-1',true,now());
       INSERT INTO "OrganizationMember"(id,"organizationId","userId",role,"updatedAt")
       VALUES ('m1','org-1','${USER}','OWNER',now())`
    );
    await sql.query(
      `INSERT INTO "Page"(id,"organizationId",title,"createdById","updatedAt","yjsState")
       VALUES ('old','org-1','old','${USER}',now(),$1)`,
      [Buffer.from(STATE)]
    );
    // The SQL file first, two times, then the push of the entrypoint: both orders must work
    await migrate();
    await migrate();
    push(url.toString());

    url.searchParams.delete('schema');
    url.searchParams.set('options', `-c search_path=${SCHEMA}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema: SCHEMA }),
    });
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
    vi.stubEnv('LIVE_ADOPTION_ENABLED', 'true');
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    service = await import('../../src/modules/collaboration/collaboration.service.js');
    encryption = await import('../../src/modules/encryption/encryption.service.js');
    app = await buildApp();
    await app.ready();
    token = (await createSession({ userId: USER })).token;
  }, 120_000);

  afterAll(async () => {
    const { destroyHocuspocusServer } =
      await import('../../src/modules/collaboration/hocuspocus.js');
    await destroyHocuspocusServer();
    await app?.close();
    await db?.$disconnect();
    await sql?.end();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
  }, 60_000);

  /** One SYNCED page in a workspace of a format. */
  async function given(contentFormat: number, fields: Partial<Prisma.PageUncheckedCreateInput>) {
    await db.page.deleteMany({ where: { id: { not: 'old' } } });
    await db.organization.update({
      where: { id: 'org-1' },
      data: { contentFormat, isEncrypted: true, encryptionDisabledAt: null },
    });
    await db.page.create({
      data: {
        id: PAGE,
        organizationId: 'org-1',
        createdById: USER,
        title: 'Page',
        syncState: 'SYNCED',
        yjsLineage: LINEAGE,
        ...fields,
      },
    });
  }
  const current = () => db.page.findUniqueOrThrow({ where: { id: PAGE } });
  const target = (format: 1 | 2) => ({
    organizationId: 'org-1',
    pageId: PAGE,
    lineage: LINEAGE,
    format,
  });
  const request = (method: 'GET' | 'POST', path: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1/organizations/org-1/pages/${path}`,
      cookies: { session_token: token, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf', 'idempotency-key': crypto.randomUUID() },
      payload,
    });

  it('gives format 1 to what exists and changes no content', async () => {
    const old = await db.page.findUniqueOrThrow({ where: { id: 'old' } });
    expect(old.yjsFormat).toBe(1);
    expect(Buffer.from(old.yjsState!)).toEqual(Buffer.from(STATE));
    const org = await db.organization.findUniqueOrThrow({ where: { id: 'org-1' } });
    expect(org.contentFormat).toBe(1);
  });

  it('keeps the checks after the push, and refuses a format that does not exist', async () => {
    const { rows } = await sql.query(
      `SELECT conname FROM pg_constraint
       WHERE connamespace = '${SCHEMA}'::regnamespace AND conname LIKE '%Format_check' ORDER BY 1`
    );
    // The name is unique in a database only by table: count them in this schema
    expect(rows).toHaveLength(TABLES.length);
    await expect(
      sql.query(`UPDATE "Organization" SET "contentFormat" = 3 WHERE id = 'org-1'`)
    ).rejects.toThrow(/contentFormat_check/);
    await expect(sql.query(`UPDATE "Page" SET "yjsFormat" = 0 WHERE id = 'old'`)).rejects.toThrow(
      /yjsFormat_check/
    );
  });

  const empty = new Uint8Array(0);
  // [workspace format, page format, state, format of the name, whether it may load and store]
  const cases: [number, number, Uint8Array<ArrayBuffer> | null, 1 | 2, boolean][] = [
    [1, 1, STATE, 1, true],
    [1, 1, null, 1, true],
    [1, 2, STATE, 1, false],
    [2, 1, STATE, 1, false],
    [2, 2, STATE, 1, false],
    [2, 2, STATE, 2, true],
    [2, 2, null, 2, true],
    [2, 1, null, 2, true],
    [2, 1, empty, 2, true],
    [2, 1, STATE, 2, false],
    [1, 2, STATE, 2, false],
    [1, 1, null, 2, false],
  ];

  it.each(cases)(
    'workspace %i, page %i, state %s, name %i: %s',
    async (contentFormat, yjsFormat, yjsState, format, allowed) => {
      await given(contentFormat, { yjsFormat, yjsState });

      const load = service.loadDocument(target(format));
      if (allowed) {
        const loaded = await load;
        expect(loaded && Buffer.from(loaded)).toEqual(
          yjsState?.byteLength ? Buffer.from(yjsState) : null
        );
      } else {
        await expect(load).rejects.toThrow('PAGE_NOT_SYNCED');
      }

      await expect(service.storeDocument(target(format), NEXT, USER)).resolves.toBe(allowed);
      const after = await current();
      expect(after.yjsFormat).toBe(allowed ? format : yjsFormat);
      expect(after.yjsState && Buffer.from(after.yjsState)).toEqual(
        allowed ? NEXT : yjsState && Buffer.from(yjsState)
      );
    }
  );

  it.each([
    ['another lineage', { yjsLineage: 'lineage-2' }],
    ['a page that is not SYNCED', { syncState: 'LEGACY' as const }],
    ['a page in the bin', { trashedAt: new Date() }],
  ])('stores no envelope document for %s', async (_label, fields) => {
    await given(2, { yjsFormat: 2, yjsState: STATE, ...fields });
    await expect(service.storeDocument(target(2), NEXT, USER)).resolves.toBe(false);
    await expect(service.loadDocument(target(2))).rejects.toThrow('PAGE_NOT_SYNCED');
  });

  it.each([
    [1, 1, STATE, false],
    [2, 2, STATE, false],
    [2, 1, null, false],
    [2, 1, empty, false],
    [2, 1, STATE, true],
  ])(
    'reports the format of workspace %i with page %i, state %s: unconverted %s',
    async (contentFormat, yjsFormat, yjsState, unconverted) => {
      await given(contentFormat, { yjsFormat, yjsState });
      await expect(service.validatePageAccess(PAGE, USER)).resolves.toMatchObject({
        hasAccess: true,
        contentFormat,
        unconverted,
      });
    }
  );

  describe('the routes of a format 2 workspace', () => {
    const REFUSED = 'CONTENT_FORMAT_NOT_SUPPORTED';
    beforeEach(() => given(2, { yjsFormat: 2, yjsState: STATE, htmlContent: null }));

    it('send the stored bytes of a page and of a version, with the format', async () => {
      const state = Buffer.from(STATE).toString('base64');
      const read = await request('GET', `${PAGE}/yjs-state`);
      expect(read.statusCode).toBe(200);
      expect(read.headers['cache-control']).toBe('no-store');
      expect(read.json().data).toEqual({ state, contentRevision: 0, yjsFormat: 2 });

      const made = await request('POST', `${PAGE}/versions`);
      expect(made.statusCode).toBe(201);
      const id = made.json().data.id;
      const version = await request('GET', `${PAGE}/versions/${id}/yjs-state`);
      expect(version.json().data).toEqual({ state, yjsFormat: 2, yjsKeyEpoch: 1 });

      const diff = await request('GET', `${PAGE}/versions/${id}/diff?compareWith=current`);
      expect(diff.statusCode).toBe(409);
      expect(diff.json().error.code).toBe(REFUSED);
    });

    it('tell the browser the format of the workspace', async () => {
      const get = (url: string) =>
        app.inject({ method: 'GET', url: `/api/v1/${url}`, cookies: { session_token: token } });
      const detail = await get('organizations/org-1');
      expect(detail.json().data.organization.contentFormat).toBe(2);
      const list = await get('organizations');
      expect(list.json().data.organizations[0].contentFormat).toBe(2);
      const me = await get('auth/me');
      expect(me.json().data.organizations[0].contentFormat).toBe(2);
    });

    it('carry the format to a duplicate, and name it in the page and its ancestors', async () => {
      const copy = await request('POST', `${PAGE}/duplicate`);
      expect(copy.json().data.page).toMatchObject({ yjsFormat: 2, syncState: 'SYNCED' });
      await db.page.create({
        data: {
          id: 'child',
          organizationId: 'org-1',
          createdById: USER,
          title: 'Child',
          parentId: PAGE,
        },
      });
      const { ancestors } = (await request('GET', 'child/ancestors')).json().data;
      expect(ancestors).toEqual([expect.objectContaining({ id: PAGE, yjsFormat: 2 })]);
    });

    it('refuse every step of an adoption', async () => {
      await given(2, { yjsState: STATE, syncState: 'LEGACY', yjsLineage: null });
      const body = {
        expectedRevision: 0,
        outcome: 'BOTH_EMPTY',
        stateDigest: 'none',
        htmlDigest: 'none',
      };
      for (const answer of [
        await request('GET', `${PAGE}/content-state`),
        await request('GET', `${PAGE}/yjs-state`),
        await request('POST', `${PAGE}/adoption`, body),
        await request('POST', `${PAGE}/needs-choice`, { expectedRevision: 0 }),
      ]) {
        expect(answer.statusCode).toBe(409);
        expect(answer.json().error.code).toBe(REFUSED);
        expect(answer.body).not.toContain(Buffer.from(STATE).toString('base64'));
      }
      expect(await current()).toMatchObject({ syncState: 'LEGACY', contentRevision: 0 });
    });

    it('refuse to turn encryption off, with no code sent', async () => {
      const answer = await app.inject({
        method: 'POST',
        url: '/api/v1/encryption/workspace/org-1/request-disable',
        cookies: { session_token: token, csrf_token: 'csrf' },
        headers: { 'x-csrf-token': 'csrf' },
        payload: { workspaceName: 'org-1' },
      });
      expect(answer.statusCode).toBe(409);
      expect(answer.json().error.code).toBe(REFUSED);
      expect(await db.encryptionChangeRequest.count()).toBe(0);

      await db.encryptionChangeRequest.create({
        data: {
          organizationId: 'org-1',
          requestedById: USER,
          type: 'DISABLE',
          status: 'VERIFIED',
          verificationCodeHash: 'hash',
          verificationExpiresAt: new Date(),
        },
      });
      await expect(
        encryption.disableWorkspaceEncryption({ organizationId: 'org-1', userId: USER })
      ).rejects.toThrow(REFUSED);
      const org = await db.organization.findUniqueOrThrow({ where: { id: 'org-1' } });
      expect(org.isEncrypted).toBe(true);
    });
  });

  describe('templates and copies in a format 2 workspace', () => {
    const KEY = new Uint8Array(32).fill(7);
    const call = (method: 'GET' | 'POST', path: string, payload?: object) =>
      app.inject({
        method,
        url: `/api/v1/organizations/org-1/${path}`,
        cookies: { session_token: token, csrf_token: 'csrf' },
        headers: { 'x-csrf-token': 'csrf' },
        payload,
      });
    /** How many rows hold the text, in a state or in the saved text. */
    const rowsWith = async (table: 'Page' | 'Template', text: string) => {
      const { rows } = await sql.query(
        `SELECT count(*)::int AS found FROM "${table}"
         WHERE position($1::bytea IN coalesce("yjsState", ''::bytea)) > 0
            OR coalesce("htmlContent", '') LIKE '%' || $2 || '%'`,
        [Buffer.from(text), text]
      );
      return rows[0].found as number;
    };
    async function seal(state: Uint8Array): Promise<Buffer> {
      const doc = new Y.Doc();
      doc
        .getArray(ENVELOPE_ARRAY)
        .push([await sealSyncEntry(KEY, 'org-1', ENTRY_KIND_SNAPSHOT, state)]);
      return Buffer.from(Y.encodeStateAsUpdate(doc));
    }
    async function open(state: Uint8Array): Promise<Y.Doc> {
      const envelope = new Y.Doc();
      Y.applyUpdate(envelope, state);
      const page = new Y.Doc();
      for (const entry of envelope.getArray<Uint8Array>(ENVELOPE_ARRAY)) {
        Y.applyUpdate(page, (await openSyncEntry(KEY, 'org-1', entry)).bytes);
      }
      return page;
    }

    beforeEach(async () => {
      await db.template.deleteMany();
      await given(2, { yjsFormat: 2, yjsState: STATE });
    });

    it('leave no readable text of a built-in template in a page', async () => {
      expect((await call('POST', 'templates/seed')).statusCode).toBe(201);
      const template = await db.template.findFirstOrThrow({ where: { name: 'Meeting Notes' } });
      const answer = await call('GET', `templates/${template.id}/yjs-state`);
      const state = Buffer.from(answer.json().data.state, 'base64');
      const source = new Y.Doc();
      Y.applyUpdate(source, state);
      const text = 'Attendees';
      expect(source.getXmlFragment('default').toString()).toContain(text);
      // Control: the search finds it in the template, which is public content
      expect(await rowsWith('Template', text)).toBeGreaterThan(0);

      const plain = await call('POST', `templates/${template.id}/use`, {});
      expect(plain.json().error.code).toBe('CONTENT_FORMAT_NOT_SUPPORTED');
      const readable = await call('POST', `templates/${template.id}/use`, {
        sealedState: state.toString('base64'),
      });
      expect(readable.json().error.code).toBe('SEALED_STATE_REFUSED');
      const made = await call('POST', `templates/${template.id}/use`, {
        sealedState: (await seal(state)).toString('base64'),
      });
      expect(made.statusCode).toBe(201);

      expect(await rowsWith('Page', text)).toBe(0);
      const page = await db.page.findUniqueOrThrow({ where: { id: made.json().data.page.id } });
      expect(page).toMatchObject({ yjsFormat: 2, syncState: 'SYNCED', htmlContent: null });
      const opened = await open(page.yjsState!);
      expect(opened.getXmlFragment('default').toString()).toBe(
        source.getXmlFragment('default').toString()
      );
      // The new page loads under its own name
      await expect(
        service.loadDocument({
          organizationId: 'org-1',
          pageId: page.id,
          lineage: page.yjsLineage!,
          format: 2,
        })
      ).resolves.toBeTruthy();
    });

    it('keep the content of a page and of a canvas, and a duplicate the type', async () => {
      for (const type of ['document', 'canvas']) {
        const made = await call('POST', 'pages', { title: type, type });
        const { id, yjsLineage, syncState } = made.json().data.page;
        expect(syncState).toBe('SYNCED');
        const content = new Y.Doc();
        content.getMap('canvas-elements').set('el-1', '{"id":"el-1"}');
        const sealed = await seal(Y.encodeStateAsUpdate(content));
        const own = {
          organizationId: 'org-1',
          pageId: id,
          lineage: yjsLineage,
          format: 2 as const,
        };
        await expect(service.storeDocument(own, sealed, USER)).resolves.toBe(true);

        const copyId = (await call('POST', `pages/${id}/duplicate`)).json().data.page.id;
        const template = (await call('POST', 'templates/from-page', { pageId: id })).json().data
          .template.id;
        const usedId = (await call('POST', `templates/${template}/use`, {})).json().data.page.id;

        const copy = await db.page.findUniqueOrThrow({ where: { id: copyId } });
        expect(copy.type).toBe(type);
        const used = await db.page.findUniqueOrThrow({ where: { id: usedId } });
        // A template has no type, so a page from one is always a document
        expect(used.type).toBe('document');
        for (const page of [copy, used]) {
          expect(page).toMatchObject({ yjsFormat: 2, syncState: 'SYNCED' });
          expect(page.yjsLineage).not.toBe(yjsLineage);
          const opened = await open(page.yjsState!);
          expect(opened.getMap('canvas-elements').get('el-1')).toBe('{"id":"el-1"}');
        }
      }
    });

    it('refuse to copy a readable state', async () => {
      await given(2, { yjsFormat: 1, yjsState: STATE });
      for (const answer of [
        await call('POST', `pages/${PAGE}/duplicate`),
        await call('POST', 'templates/from-page', { pageId: PAGE }),
      ]) {
        expect(answer.statusCode).toBe(409);
        expect(answer.json().error.code).toBe('CONTENT_FORMAT_NOT_SUPPORTED');
      }
      expect(await db.template.count()).toBe(0);
      expect(await db.page.count({ where: { id: { not: 'old' } } })).toBe(1);
    });
  });

  it('purges nothing of a format 2 workspace', async () => {
    await given(2, { yjsFormat: 2, yjsState: STATE });
    await db.organization.update({
      where: { id: 'org-1' },
      data: { isEncrypted: false, encryptionDisabledAt: new Date(0) },
    });
    await expect(encryption.purgeEncryptedData('org-1')).resolves.toBe(false);
    expect(await current()).toMatchObject({ syncState: 'SYNCED', yjsLineage: LINEAGE });
  });
});
