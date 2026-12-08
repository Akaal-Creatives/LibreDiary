/**
 * LD-37.1 on PostgreSQL: the list and read routes of saved copies, and the reason of a copy that
 * a browser keeps before a restore. Skipped unless ADOPTION_TEST_DATABASE_URL names a test
 * database. It works in its own schema with a test prefix and drops only that.
 *
 *   ADOPTION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test saved-copies.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type {
  ContentBackupFormat,
  ContentBackupKind,
  ContentBackupReason,
} from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.ADOPTION_TEST_DATABASE_URL;
const PREFIX = 't37_';
const SCHEMA = `${PREFIX}saved_${process.pid}`;
const WRITER = 'u-writer';
const OTHER = 'u-other';
const VIEWER = 'u-viewer';
const OUTSIDER = 'u-outsider';
const PAGE = 'page-a';
const SECOND = 'page-b';

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const b64 = (data: string | Uint8Array) => Buffer.from(data).toString('base64');

function makeState(text: string): Uint8Array {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  const run = new Y.XmlText();
  run.insert(0, text);
  paragraph.insert(0, [run]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  return Y.encodeStateAsUpdate(doc);
}

describe.skipIf(!databaseUrl)('saved copies on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let config: Record<string, unknown>;
  let encryptYjsState: (state: Buffer, orgId: string) => Buffer;
  const tokens: Record<string, string> = {};
  const org = 'plain';
  let rowCount = 0;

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
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    ({ env: config } = (await import('../../src/config/index.js')) as unknown as {
      env: Record<string, unknown>;
    });
    ({ encryptYjsState } = await import('../../src/modules/collaboration/yjs-encrypt.js'));
    app = await buildApp();
    await app.ready();

    for (const id of [WRITER, OTHER, VIEWER, OUTSIDER]) {
      await db.user.create({
        data: { id, email: `${id}@example.com`, name: id, emailVerified: true },
      });
      tokens[id] = (await createSession({ userId: id })).token;
    }
    for (const id of ['plain', 'elsewhere']) {
      await db.organization.create({ data: { id, name: id, slug: id } });
    }
    for (const userId of [WRITER, OTHER, VIEWER]) {
      await db.organizationMember.create({
        data: { organizationId: 'plain', userId, role: userId === WRITER ? 'OWNER' : 'MEMBER' },
      });
    }
    await db.organizationMember.create({
      data: { organizationId: 'elsewhere', userId: OUTSIDER, role: 'OWNER' },
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  });

  const send = (
    method: 'GET' | 'POST',
    path: string,
    {
      user = WRITER,
      orgId = org,
      payload,
    }: { user?: string; orgId?: string; payload?: object } = {}
  ) =>
    app.inject({
      method,
      url: `/api/v1/organizations/${orgId}/pages/${path}`,
      cookies: { session_token: tokens[user]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });

  async function makePage(id = PAGE, data: Record<string, unknown> = {}) {
    await db.page.create({
      data: {
        id,
        organizationId: org,
        createdById: WRITER,
        title: id,
        syncState: 'SYNCED',
        yjsLineage: 'L1',
        ...data,
      },
    });
  }

  async function makeCopy(
    fields: {
      kind?: ContentBackupKind;
      reason?: ContentBackupReason;
      payloadFormat?: ContentBackupFormat;
      payload?: Uint8Array;
      pending?: boolean;
      createdById?: string;
      pageId?: string;
      createdAt?: Date;
    } = {}
  ) {
    const payload = Buffer.from(fields.payload ?? `<p>copy ${++rowCount}</p>`);
    return db.pageContentBackup.create({
      data: {
        organizationId: org,
        pageId: fields.pageId ?? PAGE,
        kind: fields.kind ?? 'SERVER_HTML',
        reason: fields.reason ?? 'ADOPTION',
        payloadFormat: fields.payloadFormat ?? 'HTML_PLAIN',
        payload,
        contentHash: sha(payload),
        pending: fields.pending ?? false,
        createdById: fields.createdById ?? WRITER,
        ...(fields.createdAt && { createdAt: fields.createdAt }),
      },
    });
  }

  beforeEach(async () => {
    config.DEVICE_COPY_MAX_BYTES = 8388608;
    config.DEVICE_COPY_MAX_PER_USER_PAGE = 20;
    config.DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER = 67108864;
    await db.pageContentBackup.deleteMany();
    await db.pagePermission.deleteMany();
    await db.page.deleteMany();
  });

  describe('list', () => {
    it('lists the copies newest first, with size and maker, and no payload', async () => {
      await makePage();
      const old = await makeCopy({ createdAt: new Date('2026-12-01T10:00:00Z') });
      const recent = await makeCopy({
        kind: 'SERVER_YJS',
        reason: 'CHOICE',
        payloadFormat: 'YJS_PLAIN',
        payload: makeState('text'),
        createdById: OTHER,
        createdAt: new Date('2026-12-02T10:00:00Z'),
      });

      const response = await send('GET', `${PAGE}/saved-copies`);

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const copies = response.json().data.copies;
      expect(copies.map((copy: { id: string }) => copy.id)).toEqual([recent.id, old.id]);
      expect(copies[0]).toEqual({
        id: recent.id,
        kind: 'SERVER_YJS',
        reason: 'CHOICE',
        payloadFormat: 'YJS_PLAIN',
        deviceLabel: null,
        createdAt: '2026-12-02T10:00:00.000Z',
        createdBy: { id: OTHER, name: OTHER },
        size: recent.payload.byteLength,
      });
      expect(JSON.stringify(copies)).not.toContain('payload"');
    });

    it('leaves out pending incoming copies and the private device copies of others', async () => {
      await makePage();
      const shown = [
        await makeCopy(),
        await makeCopy({ kind: 'INCOMING_HTML', reason: 'EXTERNAL_WRITE' }),
        await makeCopy({ kind: 'DEVICE_COPY', reason: 'DEVICE_MERGE', createdById: WRITER }),
        await makeCopy({ kind: 'DEVICE_COPY', reason: 'RESTORE', createdById: OTHER }),
      ];
      await makeCopy({ kind: 'INCOMING_HTML', reason: 'EXTERNAL_WRITE', pending: true });
      await makeCopy({ kind: 'DEVICE_COPY', reason: 'DEVICE_MERGE', createdById: OTHER });
      await makeCopy({ kind: 'DEVICE_COPY', reason: 'OFFLINE_MERGE', createdById: OTHER });

      const response = await send('GET', `${PAGE}/saved-copies`);

      const ids = response.json().data.copies.map((copy: { id: string }) => copy.id);
      expect(ids.sort()).toEqual(shown.map((row) => row.id).sort());
    });

    it('lets a view-only member list the copies', async () => {
      await makePage();
      await db.pagePermission.create({
        data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
      });
      await makeCopy();

      const response = await send('GET', `${PAGE}/saved-copies`, { user: VIEWER });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.copies).toHaveLength(1);
    });

    it('refuses a page in the trash, a page of another workspace and a stranger', async () => {
      await makePage(PAGE, { trashedAt: new Date() });
      await makeCopy();
      expect((await send('GET', `${PAGE}/saved-copies`)).json().error.code).toBe('PAGE_IN_TRASH');

      const other = await send('GET', `${PAGE}/saved-copies`, {
        user: OUTSIDER,
        orgId: 'elsewhere',
      });
      expect(other.statusCode).toBe(404);
      expect(other.json().error.code).toBe('PAGE_NOT_FOUND');

      const stranger = await send('GET', `${PAGE}/saved-copies`, { user: OUTSIDER });
      expect(stranger.statusCode).toBe(403);
    });

    it('refuses a member with no access to a private page', async () => {
      await makePage();
      await db.pagePermission.create({
        data: { pageId: PAGE, userId: WRITER, level: 'FULL_ACCESS', grantedById: WRITER },
      });
      await makeCopy();

      const response = await send('GET', `${PAGE}/saved-copies`, { user: OTHER });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('PAGE_NO_ACCESS');
    });
  });

  describe('read', () => {
    it('sends each client form as stored', async () => {
      await makePage();
      for (const [payloadFormat, payload] of [
        ['HTML_PLAIN', Buffer.from('<p>old</p>')],
        ['HTML_ENVELOPE', Buffer.from('\x01sealed-envelope-text-long-enough')],
        ['YJS_PLAIN', makeState('old')],
        ['YJS_CLIENT_ENCRYPTED', Buffer.from('sealed-bytes-that-no-server-can-read')],
      ] as const) {
        const row = await makeCopy({ payloadFormat, payload });

        const response = await send('GET', `${PAGE}/saved-copies/${row.id}`);

        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.json().data).toEqual({ format: payloadFormat, payload: b64(payload) });
      }
    });

    it('opens the server encryption for an editor, and refuses a view-only member', async () => {
      await makePage();
      const state = Buffer.from(makeState('kept'));
      const row = await makeCopy({
        kind: 'SERVER_YJS',
        payloadFormat: 'YJS_LDYE',
        payload: encryptYjsState(state, org),
      });
      await db.pagePermission.create({
        data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
      });

      const editor = await send('GET', `${PAGE}/saved-copies/${row.id}`);
      const viewer = await send('GET', `${PAGE}/saved-copies/${row.id}`, { user: VIEWER });

      expect(editor.json().data).toEqual({ format: 'YJS_PLAIN', payload: b64(state) });
      expect(viewer.statusCode).toBe(403);
      expect(viewer.json().error.code).toBe('PAGE_READ_ONLY');
    });

    it('answers 422 when the server cannot open its encryption', async () => {
      await makePage();
      const row = await makeCopy({
        kind: 'SERVER_YJS',
        payloadFormat: 'YJS_LDYE',
        payload: Buffer.from('LDYE-not-really'),
      });

      const response = await send('GET', `${PAGE}/saved-copies/${row.id}`);

      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('SAVED_COPY_UNREADABLE');
    });

    it('refuses a copy of another page, a pending copy and a private copy of another member', async () => {
      await makePage();
      await makePage(SECOND);
      const elsewhere = await makeCopy({ pageId: SECOND });
      const pending = await makeCopy({
        kind: 'INCOMING_HTML',
        reason: 'EXTERNAL_WRITE',
        pending: true,
      });
      const private_ = await makeCopy({
        kind: 'DEVICE_COPY',
        reason: 'DEVICE_MERGE',
        createdById: OTHER,
      });

      for (const row of [elsewhere, pending, private_]) {
        const response = await send('GET', `${PAGE}/saved-copies/${row.id}`);
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe('SAVED_COPY_NOT_FOUND');
      }
      // The maker of the private copy can read it
      const own = await send('GET', `${PAGE}/saved-copies/${private_.id}`, { user: OTHER });
      expect(own.statusCode).toBe(200);
    });

    it('refuses a page in the trash and a page of another workspace', async () => {
      await makePage(PAGE, { trashedAt: new Date() });
      const row = await makeCopy();

      const trashed = await send('GET', `${PAGE}/saved-copies/${row.id}`);
      const other = await send('GET', `${PAGE}/saved-copies/${row.id}`, {
        user: OUTSIDER,
        orgId: 'elsewhere',
      });

      expect(trashed.json().error.code).toBe('PAGE_IN_TRASH');
      expect(other.json().error.code).toBe('PAGE_NOT_FOUND');
    });
  });

  describe('the copy before a restore', () => {
    const body = (extra: object = {}) => ({
      format: 'YJS_PLAIN',
      payload: b64(makeState(`present ${Math.random()}`)),
      deviceLabel: 'Firefox, 09/12/2026',
      ...extra,
    });

    it('stores the reason RESTORE and shows the copy to other members', async () => {
      await makePage();

      const stored = await send('POST', `${PAGE}/device-copies`, {
        payload: body({ reason: 'RESTORE' }),
      });
      const seen = await send('GET', `${PAGE}/saved-copies`, { user: OTHER });

      expect(stored.statusCode).toBe(201);
      const rows = await db.pageContentBackup.findMany({ where: { pageId: PAGE } });
      expect(rows.map((row) => [row.kind, row.reason])).toEqual([['DEVICE_COPY', 'RESTORE']]);
      expect(seen.json().data.copies).toHaveLength(1);
    });

    it('refuses RESTORE from a view-only member, and stores nothing', async () => {
      await makePage();
      await db.pagePermission.create({
        data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
      });

      const refused = await send('POST', `${PAGE}/device-copies`, {
        user: VIEWER,
        payload: body({ reason: 'RESTORE' }),
      });

      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('PAGE_READ_ONLY');
      expect(await db.pageContentBackup.count()).toBe(0);
    });

    it('keeps DEVICE_MERGE as the default and refuses an unknown reason', async () => {
      await makePage();

      await send('POST', `${PAGE}/device-copies`, { payload: body() });
      const refused = await send('POST', `${PAGE}/device-copies`, {
        payload: body({ reason: 'ADOPTION' }),
      });

      const rows = await db.pageContentBackup.findMany({ where: { pageId: PAGE } });
      expect(rows.map((row) => row.reason)).toEqual(['DEVICE_MERGE']);
      expect(refused.statusCode).toBe(400);
    });
  });
});
