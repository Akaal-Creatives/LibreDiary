/**
 * Every route that changes a page refuses a member who can only view it, and
 * accepts everyone else. Prisma is mocked, so these run everywhere; the same
 * cases run against PostgreSQL in tests/integration/view-only-writes.db.test.ts.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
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
} from '../../../../tests/view-only/cases.js';

const { prisma, writes } = vi.hoisted(() => {
  const writes: string[] = [];
  const write = (name: string, result: unknown = {}) =>
    vi.fn(async () => {
      writes.push(name);
      return result;
    });
  const row = (name: string) => ({
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    aggregate: vi.fn(async () => ({ _max: { position: 0 } })),
    create: write(`${name}.create`, { id: 'new', createdAt: new Date(), updatedAt: new Date() }),
    update: write(`${name}.update`, { id: 'new', createdAt: new Date(), updatedAt: new Date() }),
    updateMany: write(`${name}.updateMany`),
    updateManyAndReturn: write(`${name}.updateManyAndReturn`, [
      { id: 'new', createdAt: new Date(), updatedAt: new Date() },
    ]),
    delete: write(`${name}.delete`),
  });
  const prisma = {
    page: row('page'),
    pagePermission: row('pagePermission'),
    pageVersion: row('pageVersion'),
    file: row('file'),
    organization: row('organization'),
    organizationMember: row('organizationMember'),
    user: row('user'),
    auditLog: { create: vi.fn(async () => ({})) },
    idempotencyKey: row('idempotencyKey'),
    $queryRaw: vi.fn(async () => []),
    $queryRawUnsafe: vi.fn(),
    $transaction: vi.fn(),
  };
  return { prisma, writes };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../notifications/notifications.service.js', () => ({
  createPageSharedNotification: vi.fn(),
}));
vi.mock('../../webhooks/webhook-delivery.service.js', () => ({
  triggerWebhooks: vi.fn(async () => {}),
}));
vi.mock('../../search/meilisearch.service.js', () => ({
  indexPage: vi.fn(async () => {}),
  removePage: vi.fn(async () => {}),
}));
const storage = vi.hoisted(() => ({
  upload: vi.fn(async () => 'stored'),
  getUrl: vi.fn(async () => '/uploads/stored'),
  delete: vi.fn(async () => {}),
}));
vi.mock('../../files/storage/index.js', () => ({ getStorageProvider: () => storage }));
vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.user = { id: request.headers['x-user'] } as FastifyRequest['user'];
  },
}));
vi.mock('../../organizations/organizations.middleware.js', () => ({
  requireOrgAccess: async () => {},
}));

import { pagesRoutes, trashRoutes } from '../../pages/pages.routes.js';
import versionsRoutes from '../../collaboration/versions.routes.js';
import { filesRoutes } from '../../files/files.routes.js';
import permissionsRoutes from '../permissions.routes.js';
import { canEditPage } from '../permissions.service.js';

const basePage = {
  organizationId: ORG,
  createdById: USERS.creator,
  parentId: null,
  position: 0,
  title: 'Page',
  publicSlug: null,
  isPublic: false,
  trashedAt: null,
  yjsState: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

type Where = Record<string, unknown> & { pageId?: string | { in: string[] } };

/** Answers the two grant lookups the services make. */
function findGrant({ where }: { where: Where }) {
  if (typeof where.id === 'string') {
    return { id: where.id, pageId: PAGE, level: 'VIEW', shareToken: SHARE };
  }
  const ids = typeof where.pageId === 'object' ? where.pageId.in : [where.pageId];
  // PARENT carries no grant: only its child does
  if (!ids.some((id) => id === PAGE || id === TRASHED)) return null;
  const grant = GRANTS.find(
    (g) => g.userId === where.userId && g.level === where.level && g.daysLeft === null
  );
  // The creator is excluded by the page relation filter
  return grant && grant.userId !== USERS.creator ? grant : null;
}

describe('view-only writes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(multipart);
    const org = '/organizations/:orgId';
    await app.register(pagesRoutes, { prefix: `${org}/pages` });
    await app.register(trashRoutes, { prefix: `${org}/trash` });
    await app.register(versionsRoutes, { prefix: `${org}/pages/:pageId/versions` });
    await app.register(permissionsRoutes, { prefix: `${org}/pages/:pageId/permissions` });
    await app.register(filesRoutes, { prefix: `${org}/files` });
    await app.ready();
  });

  afterAll(() => app.close());

  beforeEach(() => {
    writes.length = 0;
    storage.upload.mockClear();
    storage.delete.mockClear();
    const findPage = async ({ where }: { where: { id?: unknown } }) => {
      if (typeof where.id !== 'string') return null;
      return { ...basePage, id: where.id, trashedAt: where.id === TRASHED ? new Date() : null };
    };
    prisma.page.findFirst.mockImplementation(findPage);
    prisma.page.findUnique.mockImplementation(findPage);
    prisma.$queryRawUnsafe.mockImplementation(async (_sql: string, id: string) =>
      id === PARENT ? [{ id: PAGE }] : []
    );
    prisma.$transaction.mockImplementation(async (run: (tx: typeof prisma) => unknown) =>
      run(prisma)
    );
    prisma.organizationMember.findUnique.mockImplementation(async () => ({ role: 'MEMBER' }));
    prisma.organization.findUnique.mockResolvedValue({ isEncrypted: false });
    prisma.pagePermission.findFirst.mockImplementation(async (args: { where: Where }) =>
      // Granting looks for an existing grant by page and user only
      args.where.level === undefined && args.where.id === undefined ? null : findGrant(args)
    );
    prisma.pagePermission.findUnique.mockResolvedValue({ pageId: PAGE, shareToken: SHARE });
    prisma.pageVersion.findFirst.mockResolvedValue({
      id: VERSION,
      version: 1,
      title: 'Old',
      htmlContent: '<p>Old</p>',
      yjsState: null,
    });
    prisma.file.findFirst.mockResolvedValue({ id: FILE, pageId: PAGE, storagePath: 'a' });
    prisma.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });
  });

  const send = (userId: string, write: WriteCase) => {
    const { payload, headers } = payloadOf(write);
    return app.inject({
      method: write.method,
      url: write.url,
      headers: { ...headers, 'x-user': userId },
      payload,
    });
  };

  describe.each(WRITE_CASES)('$name', (write) => {
    it('refuses a member who can only view and writes nothing', async () => {
      const response = await send(USERS.viewer, write);

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('PAGE_READ_ONLY');
      expect(writes).toEqual([]);
      expect(storage.upload).not.toHaveBeenCalled();
      expect(storage.delete).not.toHaveBeenCalled();
    });

    it.each(ALLOWED)('accepts the %s', async (who) => {
      const response = await send(USERS[who], write);

      expect(response.statusCode, response.body).toBe(write.ok);
    });
  });

  it.each([
    ['grant', 'PATCH', `permissions/g-viewer`],
    ['share link', 'DELETE', `permissions/share-link/${SHARE}`],
  ] as const)('refuses a %s id that belongs to another page', async (_what, method, path) => {
    prisma.pagePermission.findFirst.mockResolvedValue(null);

    const response = await app.inject({
      method,
      url: `/organizations/${ORG}/pages/${PARENT}/${path}`,
      headers: { 'x-user': USERS.viewer },
      payload: method === 'PATCH' ? { level: 'EDIT' } : undefined,
    });

    expect(response.statusCode).toBe(404);
    expect(writes).toEqual([]);
  });

  it('refuses permission changes on a page of another workspace', async () => {
    prisma.page.findFirst.mockResolvedValue(null);

    const response = await app.inject({
      method: 'DELETE',
      url: `/organizations/${ORG}/pages/${PAGE}/permissions/g-viewer`,
      headers: { 'x-user': USERS.member },
    });

    expect(response.statusCode).toBe(404);
    expect(writes).toEqual([]);
  });

  it('lets a member who can only view duplicate the page, not change the source', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/organizations/${ORG}/pages/${PAGE}/duplicate`,
      headers: { 'x-user': USERS.viewer },
    });

    expect(response.statusCode).toBe(201);
    expect(writes).toEqual(['page.create']);
  });

  it('sends canEdit, and a new ETag when the right changes', async () => {
    const read = (userId: string, etag = '') =>
      app.inject({
        method: 'GET',
        url: `/organizations/${ORG}/pages/${PAGE}`,
        headers: { 'x-user': userId, 'if-none-match': etag },
      });

    const asMember = await read(USERS.member);
    const asViewer = await read(USERS.viewer, asMember.headers.etag as string);

    expect(asMember.json().data.page.canEdit).toBe(true);
    expect(asViewer.statusCode).toBe(200);
    expect(asViewer.json().data.page.canEdit).toBe(false);
    expect((await read(USERS.member, asMember.headers.etag as string)).statusCode).toBe(304);
  });

  describe('canEditPage', () => {
    it('is true for a member without a grant', async () => {
      await expect(canEditPage(PAGE, USERS.member)).resolves.toBe(true);
    });

    it('is false for a user who is not a member', async () => {
      prisma.organizationMember.findUnique.mockResolvedValue(null);

      await expect(canEditPage(PAGE, USERS.member)).resolves.toBe(false);
    });

    it('is false for a trashed page', async () => {
      await expect(canEditPage(TRASHED, USERS.member)).resolves.toBe(false);
    });

    it('is false for a page that does not exist', async () => {
      prisma.page.findFirst.mockResolvedValue(null);

      await expect(canEditPage(PAGE, USERS.member)).resolves.toBe(false);
    });

    it('asks for unexpired VIEW grants on pages the user did not create', async () => {
      await canEditPage(PAGE, USERS.member);

      expect(prisma.pagePermission.findFirst).toHaveBeenCalledWith({
        where: {
          pageId: { in: [PAGE] },
          userId: USERS.member,
          level: 'VIEW',
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          page: { createdById: { not: USERS.member } },
        },
        select: { id: true },
      });
    });
  });
});
