/**
 * "View-only members cannot change a page", against PostgreSQL, through the
 * real application. Runs when VIEW_ONLY_TEST_DATABASE_URL names a test
 * database. It works in its own schema with a test prefix and drops only that.
 *
 *   VIEW_ONLY_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test view-only
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import {
  ALLOWED,
  FILE,
  GRANTS,
  ORG,
  PAGE,
  PARENT,
  TRASHED,
  USERS,
  VERSION,
  SHARE,
  WRITE_CASES,
  payloadOf,
  type WriteCase,
} from '../view-only/cases.js';

const databaseUrl = process.env.VIEW_ONLY_TEST_DATABASE_URL;
const PREFIX = 't27_';
const SCHEMA = `${PREFIX}view_only_${process.pid}`;

describe.skipIf(!databaseUrl)('view-only writes on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let uploads: string;
  const tokens = new Map<string, string>();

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
    uploads = await mkdtemp(join(tmpdir(), PREFIX));
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('STORAGE_LOCAL_PATH', uploads);
    vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    app = await buildApp();
    await app.ready();

    await db.organization.create({ data: { id: ORG, name: 'View only', slug: ORG } });
    for (const id of [...Object.values(USERS), 'u-other']) {
      await db.user.create({
        data: { id, email: `${id}@example.com`, name: id, emailVerified: true },
      });
      await db.organizationMember.create({
        data: { organizationId: ORG, userId: id, role: 'MEMBER' },
      });
      tokens.set(id, (await createSession({ userId: id })).token);
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (uploads) await rm(uploads, { recursive: true, force: true });
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await db.file.deleteMany();
    await db.idempotencyKey.deleteMany();
    await db.page.deleteMany();

    const common = { organizationId: ORG, createdById: USERS.creator };
    await db.page.create({ data: { ...common, id: PARENT, title: 'Parent' } });
    await db.page.create({
      data: {
        ...common,
        id: PAGE,
        parentId: PARENT,
        title: 'Page',
        htmlContent: '<p>original</p>',
      },
    });
    await db.page.create({
      data: { ...common, id: TRASHED, title: 'Binned', trashedAt: new Date() },
    });
    for (const pageId of [PAGE, TRASHED]) {
      for (const grant of GRANTS) {
        await db.pagePermission.create({
          data: {
            // The case table names the grants of PAGE
            id: pageId === PAGE ? grant.id : `${grant.id}-binned`,
            pageId,
            userId: grant.userId,
            level: grant.level,
            expiresAt:
              grant.daysLeft === null ? null : new Date(Date.now() + grant.daysLeft * 86_400_000),
            grantedById: USERS.creator,
          },
        });
      }
    }
    await db.pagePermission.create({
      data: {
        id: SHARE,
        pageId: PAGE,
        level: 'VIEW',
        shareToken: SHARE,
        grantedById: USERS.creator,
      },
    });
    await db.pageVersion.create({
      data: {
        id: VERSION,
        pageId: PAGE,
        version: 1,
        title: 'Old',
        htmlContent: '<p>Old</p>',
        createdById: USERS.creator,
      },
    });
    await db.file.create({
      data: {
        id: FILE,
        organizationId: ORG,
        pageId: PAGE,
        name: 'a.txt',
        originalName: 'a.txt',
        mimeType: 'text/plain',
        size: 1,
        storageType: 'LOCAL',
        storagePath: `${ORG}/a.txt`,
        uploadedById: USERS.creator,
      },
    });
  });

  const send = (userId: string, write: WriteCase) => {
    const { payload, headers } = payloadOf(write);
    return app.inject({
      method: write.method,
      url: `/api/v1${write.url}`,
      cookies: { session_token: tokens.get(userId)!, csrf_token: 'csrf' },
      headers: { ...headers, 'x-csrf-token': 'csrf' },
      payload,
    });
  };

  const snapshot = async () => ({
    pages: await db.page.findMany({
      orderBy: { id: 'asc' },
      select: {
        id: true,
        htmlContent: true,
        title: true,
        icon: true,
        coverUrl: true,
        isPublic: true,
        publicSlug: true,
        parentId: true,
        position: true,
        trashedAt: true,
        updatedAt: true,
      },
    }),
    grants: await db.pagePermission.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, level: true },
    }),
    versions: await db.pageVersion.count(),
    files: await db.file.findMany({ orderBy: { id: 'asc' }, select: { id: true } }),
  });

  describe.each(WRITE_CASES)('$name', (write) => {
    it('refuses a member who can only view and changes nothing', async () => {
      const before = await snapshot();

      const response = await send(USERS.viewer, write);

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('PAGE_READ_ONLY');
      expect(await snapshot()).toEqual(before);
    });

    it.each(ALLOWED)('accepts the %s', async (who) => {
      const response = await send(USERS[who], write);

      expect(response.statusCode, response.body).toBe(write.ok);
    });
  });

  it('lets a member who can only view duplicate the page, leaving it unchanged', async () => {
    const before = await db.page.findUniqueOrThrow({ where: { id: PAGE } });

    const response = await send(USERS.viewer, {
      name: 'duplicate',
      method: 'POST',
      url: `/organizations/${ORG}/pages/${PAGE}/duplicate`,
      ok: 201,
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().data.page.canEdit).toBe(true);
    expect(await db.page.findUniqueOrThrow({ where: { id: PAGE } })).toEqual(before);
  });

  it('refuses a bearer token on a page route', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/v1/organizations/${ORG}/pages/${PAGE}`,
      cookies: { csrf_token: 'csrf' },
      headers: { authorization: 'Bearer ld_anything', 'x-csrf-token': 'csrf' },
      payload: { title: 'By token' },
    });

    expect(response.statusCode).toBe(401);
  });

  it('sends canEdit, and a new ETag when the right changes', async () => {
    const read = (userId: string, etag?: string) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/organizations/${ORG}/pages/${PAGE}`,
        cookies: { session_token: tokens.get(userId)! },
        headers: etag ? { 'if-none-match': etag } : {},
      });

    const asMember = await read(USERS.member);
    expect(asMember.json().data.page.canEdit).toBe(true);
    expect((await read(USERS.viewer)).json().data.page.canEdit).toBe(false);

    await db.pagePermission.create({
      data: { pageId: PAGE, userId: USERS.member, level: 'VIEW', grantedById: USERS.creator },
    });
    const after = await read(USERS.member, asMember.headers.etag as string);

    expect(after.statusCode).toBe(200);
    expect(after.json().data.page.canEdit).toBe(false);
  });
});
