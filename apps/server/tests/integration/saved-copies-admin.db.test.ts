/**
 * LD-37.2 on PostgreSQL: the workspace view of saved copies for owners and admins, the one
 * delete a person starts, and the deletions that remove copies with their page. Skipped unless
 * ADOPTION_TEST_DATABASE_URL names a test database. It works in its own schema with a test
 * prefix and drops only that.
 *
 *   ADOPTION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test saved-copies-admin.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.ADOPTION_TEST_DATABASE_URL;
const PREFIX = 't37_';
const SCHEMA = `${PREFIX}admin_${process.pid}`;
const OWNER = 'u-owner';
const ADMIN = 'u-admin';
const MEMBER = 'u-member';
const OUTSIDER = 'u-outsider';
const ORG = 'plain';
const OTHER_ORG = 'elsewhere';

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

describe.skipIf(!databaseUrl)('saved copies of a workspace on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  const tokens: Record<string, string> = {};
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
    app = await buildApp();
    await app.ready();

    for (const id of [OWNER, ADMIN, MEMBER, OUTSIDER]) {
      await db.user.create({
        data: { id, email: `${id}@example.com`, name: id, emailVerified: true },
      });
      tokens[id] = (await createSession({ userId: id })).token;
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
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await db.auditLog.deleteMany();
    await db.pageContentBackup.deleteMany();
    await db.page.deleteMany();
    await db.organizationMember.deleteMany();
    await db.organization.deleteMany();
    for (const id of [ORG, OTHER_ORG]) {
      await db.organization.create({ data: { id, name: id, slug: id } });
    }
    await db.organizationMember.createMany({
      data: [
        { organizationId: ORG, userId: OWNER, role: 'OWNER' },
        { organizationId: ORG, userId: ADMIN, role: 'ADMIN' },
        { organizationId: ORG, userId: MEMBER, role: 'MEMBER' },
        { organizationId: OTHER_ORG, userId: OUTSIDER, role: 'OWNER' },
      ],
    });
  });

  const send = (
    method: 'GET' | 'DELETE',
    query = '',
    { user = ADMIN, orgId = ORG }: { user?: string; orgId?: string } = {}
  ) =>
    app.inject({
      method,
      url: `/api/v1/organizations/${orgId}/saved-copies${query}`,
      cookies: { session_token: tokens[user]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
    });

  async function makePage(id: string, data: Record<string, unknown> = {}) {
    await db.page.create({
      data: { id, organizationId: ORG, createdById: OWNER, title: id, ...data },
    });
  }

  async function makeCopy(
    pageId: string,
    fields: { createdAt?: Date; pending?: boolean; organizationId?: string; bytes?: number } = {}
  ) {
    const payload = Buffer.alloc(fields.bytes ?? 10, `copy ${++rowCount} `);
    return db.pageContentBackup.create({
      data: {
        organizationId: fields.organizationId ?? ORG,
        pageId,
        kind: fields.pending ? 'INCOMING_HTML' : 'SERVER_HTML',
        reason: fields.pending ? 'EXTERNAL_WRITE' : 'ADOPTION',
        payloadFormat: 'HTML_PLAIN',
        payload,
        contentHash: sha(payload),
        pending: fields.pending ?? false,
        createdById: OWNER,
        ...(fields.createdAt && { createdAt: fields.createdAt }),
      },
    });
  }

  const OLD = new Date('2026-11-01T10:00:00Z');
  const RECENT = new Date('2026-12-05T10:00:00Z');
  const CUTOFF = '2026-12-01T00:00:00Z';

  describe('summary', () => {
    it('shows the count, the stored size and the pages that wait for a choice', async () => {
      await makePage('page-a', { syncState: 'NEEDS_CHOICE' });
      await makePage('page-b', { syncState: 'SYNCED' });
      await makePage('page-c', { syncState: 'NEEDS_CHOICE', trashedAt: new Date() });
      await makeCopy('page-a', { bytes: 100 });
      await makeCopy('page-b', { bytes: 250 });
      await makeCopy('page-b', { bytes: 50, pending: true });
      await db.page.create({
        data: { id: 'far', organizationId: OTHER_ORG, createdById: OUTSIDER, title: 'far' },
      });
      await makeCopy('far', { organizationId: OTHER_ORG, bytes: 999 });

      const response = await send('GET');

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json().data).toEqual({
        count: 3,
        totalBytes: 400,
        waitingPages: [{ id: 'page-a', title: 'page-a', updatedAt: expect.any(String) }],
      });
    });

    it('shows zero for a workspace with no copies', async () => {
      const response = await send('GET', '', { user: OWNER });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual({ count: 0, totalBytes: 0, waitingPages: [] });
    });
  });

  describe('delete older than a date', () => {
    it('deletes only copies older than the date and never a pending incoming copy', async () => {
      await makePage('page-a');
      const old = await makeCopy('page-a', { createdAt: OLD });
      const recent = await makeCopy('page-a', { createdAt: RECENT });
      const waiting = await makeCopy('page-a', { createdAt: OLD, pending: true });
      await db.page.create({
        data: { id: 'far', organizationId: OTHER_ORG, createdById: OUTSIDER, title: 'far' },
      });
      const elsewhere = await makeCopy('far', { organizationId: OTHER_ORG, createdAt: OLD });

      const response = await send('DELETE', `?before=${CUTOFF}`);

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual({ deleted: 1 });
      const left = (await db.pageContentBackup.findMany({ select: { id: true } })).map(
        (row) => row.id
      );
      expect(left.sort()).toEqual([recent.id, waiting.id, elsewhere.id].sort());
      expect(left).not.toContain(old.id);

      // The audit write does not block the reply
      await vi.waitFor(async () => {
        const audit = await db.auditLog.findFirst({ where: { action: 'SAVED_COPIES_DELETED' } });
        expect(audit).toMatchObject({
          userId: ADMIN,
          organizationId: ORG,
          metadata: { before: '2026-12-01T00:00:00.000Z', deleted: 1 },
        });
      });
    });

    it('lets an owner delete as well', async () => {
      await makePage('page-a');
      await makeCopy('page-a', { createdAt: OLD });

      const response = await send('DELETE', `?before=${CUTOFF}`, { user: OWNER });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual({ deleted: 1 });
    });

    it.each([
      ['no date', ''],
      ['an empty date', '?before='],
      ['a date that is not a time', '?before=yesterday'],
      ['a time with no zone', '?before=2026-12-01T00:00:00'],
      ['an impossible date', '?before=2026-13-45T00:00:00Z'],
      ['a time in the future', '?before=2999-01-01T00:00:00Z'],
    ])('refuses %s and deletes nothing', async (_name, query) => {
      await makePage('page-a');
      await makeCopy('page-a', { createdAt: OLD });

      const response = await send('DELETE', query);

      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('INVALID_DATE');
      expect(await db.pageContentBackup.count()).toBe(1);
    });
  });

  describe('who may use the routes', () => {
    it.each(['GET', 'DELETE'] as const)(
      'refuses a member with no admin role: %s',
      async (method) => {
        await makePage('page-a');
        await makeCopy('page-a', { createdAt: OLD });

        const response = await send(method, `?before=${CUTOFF}`, { user: MEMBER });

        expect(response.statusCode).toBe(403);
        expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
        expect(await db.pageContentBackup.count()).toBe(1);
      }
    );

    it('refuses an owner of another workspace', async () => {
      await makePage('page-a');
      await makeCopy('page-a', { createdAt: OLD });

      const response = await send('DELETE', `?before=${CUTOFF}`, { user: OUTSIDER });

      expect(response.statusCode).toBe(403);
      expect(await db.pageContentBackup.count()).toBe(1);
    });
  });

  describe('deletions that remove copies with their page', () => {
    it('deletes the copies of a page when the page is deleted', async () => {
      await makePage('page-a');
      await makePage('page-b');
      await makeCopy('page-a');
      const kept = await makeCopy('page-b');

      await db.page.delete({ where: { id: 'page-a' } });

      const left = await db.pageContentBackup.findMany({ select: { id: true } });
      expect(left).toEqual([{ id: kept.id }]);
    });

    it('deletes the copies of every page when the workspace is deleted', async () => {
      await makePage('page-a');
      await makeCopy('page-a');
      await makeCopy('page-a', { pending: true });

      await db.organization.delete({ where: { id: ORG } });

      expect(await db.pageContentBackup.count()).toBe(0);
    });
  });
});
