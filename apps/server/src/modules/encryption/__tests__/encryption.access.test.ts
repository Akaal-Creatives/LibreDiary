/**
 * Who may call the workspace encryption routes. Real routes, service and
 * organisation middleware; Prisma is an in-memory fake, so no database is used.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest, HTTPMethods } from 'fastify';

const state = vi.hoisted(() => ({ userId: 'outsider' }));

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  organizationMember: { findUnique: vi.fn(), findMany: vi.fn() },
  workspaceKeyShare: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
  },
  userEncryption: { findUnique: vi.fn() },
  encryptionChangeRequest: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  page: { count: vi.fn() },
  database: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));

const mockSendOtp = vi.hoisted(() => vi.fn());

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.user = { id: state.userId, email: 'u@example.com', name: 'U' } as never;
  },
}));
vi.mock('../../../services/email.service.js', () => ({
  sendEncryptionChangeOtpEmail: mockSendOtp,
}));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));

import { encryptionRoutes } from '../encryption.routes.js';

const roles: Record<string, 'OWNER' | 'ADMIN' | 'MEMBER'> = {
  owner: 'OWNER',
  admin: 'ADMIN',
  member: 'MEMBER',
};

const share = { userId: 'owner', encryptedKey: 'k', nonce: 'n', sharedByPublicKey: 'p' };
const keyBody = { encryptedKey: 'k', nonce: 'n', sharedByPublicKey: 'p' };
const nameBody = { workspaceName: 'Acme' };
const codeBody = { code: '123456' };

interface Route {
  method: HTTPMethods;
  path: string;
  adminOnly: boolean;
  body?: Record<string, string>;
}

const ROUTES: Route[] = [
  { method: 'POST', path: 'enable', adminOnly: true, body: keyBody },
  { method: 'GET', path: 'key-share', adminOnly: false },
  { method: 'POST', path: 'key-share/upgrade', adminOnly: false },
  { method: 'POST', path: 'key-share/confirm', adminOnly: false },
  {
    method: 'POST',
    path: 'key-shares',
    adminOnly: true,
    body: { ...keyBody, targetUserId: 'member' },
  },
  { method: 'GET', path: 'key-shares', adminOnly: true },
  { method: 'POST', path: 'request-enable', adminOnly: true, body: nameBody },
  { method: 'POST', path: 'verify-enable', adminOnly: true, body: codeBody },
  { method: 'POST', path: 'request-disable', adminOnly: true, body: nameBody },
  { method: 'POST', path: 'verify-disable', adminOnly: true, body: codeBody },
  { method: 'POST', path: 'disable', adminOnly: true },
  { method: 'POST', path: 'cancel-disable', adminOnly: true },
  { method: 'GET', path: 'pending-members', adminOnly: true },
  { method: 'GET', path: 'upgrade', adminOnly: true },
  { method: 'POST', path: 'upgrade/start', adminOnly: true },
  { method: 'GET', path: 'upgrade/items', adminOnly: true },
  { method: 'GET', path: 'upgrade/items/:kind/:itemId', adminOnly: true },
  { method: 'PUT', path: 'upgrade/items/:kind/:itemId', adminOnly: true },
  { method: 'DELETE', path: 'upgrade/items/:kind/:itemId', adminOnly: true },
  { method: 'PUT', path: 'upgrade/unopened/:kind/:itemId', adminOnly: true },
  { method: 'POST', path: 'upgrade/finish', adminOnly: true },
  { method: 'GET', path: 'upgrade/files/:fileId', adminOnly: true },
  { method: 'PUT', path: 'upgrade/files/:fileId', adminOnly: true },
];

describe('workspace encryption route access', () => {
  let app: FastifyInstance;
  let registered: string[];

  beforeEach(async () => {
    vi.clearAllMocks();
    state.userId = 'outsider';
    const org = { id: 'org-1', isEncrypted: true, deletedAt: null };
    mockPrisma.organization.findFirst.mockResolvedValue(org);
    mockPrisma.organization.findUnique.mockResolvedValue(org);
    mockPrisma.organizationMember.findUnique.mockImplementation(
      async ({ where }: { where: { organizationId_userId: { userId: string } } }) => {
        const role = roles[where.organizationId_userId.userId];
        return role ? { role } : null;
      }
    );
    mockPrisma.organizationMember.findMany.mockResolvedValue([
      { userId: 'member', user: { email: 'secret@example.com', name: 'S', encryption: null } },
    ]);
    mockPrisma.workspaceKeyShare.findMany.mockResolvedValue([share]);
    mockPrisma.workspaceKeyShare.findUnique.mockResolvedValue(share);
    mockPrisma.userEncryption.findUnique.mockResolvedValue({ publicKey: 'p' });

    registered = [];
    app = Fastify();
    app.addHook('onRoute', (route) => {
      if (route.url.includes('/workspace/') && route.method !== 'HEAD') {
        registered.push(`${String(route.method)} ${route.url.split('/:organizationId/').pop()}`);
      }
    });
    await app.register(encryptionRoutes, { prefix: '/encryption' });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = (route: Route) =>
    app.inject({
      method: route.method as 'GET' | 'POST',
      url: `/encryption/workspace/org-1/${route.path}`,
      ...(route.body ? { payload: route.body } : {}),
    });

  const expectNothingWritten = () => {
    for (const write of [
      mockPrisma.organization.update,
      mockPrisma.workspaceKeyShare.upsert,
      mockPrisma.workspaceKeyShare.create,
      mockPrisma.workspaceKeyShare.update,
      mockPrisma.encryptionChangeRequest.create,
      mockPrisma.encryptionChangeRequest.update,
      mockPrisma.encryptionChangeRequest.updateMany,
      mockPrisma.$transaction,
      mockSendOtp,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
  };

  it('lists every workspace route in this test', () => {
    expect(registered.sort()).toEqual(ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  it.each(ROUTES)('refuses a non-member: $method $path', async (route) => {
    const response = await call(route);

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('NOT_ORG_MEMBER');
    expect(response.body).not.toContain('secret@example.com');
    expectNothingWritten();
  });

  it.each(ROUTES.filter((r) => r.adminOnly))(
    'refuses a plain member: $method $path',
    async (route) => {
      state.userId = 'member';

      const response = await call(route);

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
      expectNothingWritten();
    }
  );

  it.each(ROUTES)('refuses a deleted or unknown workspace: $method $path', async (route) => {
    state.userId = 'owner';
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const response = await call(route);

    expect(response.statusCode).toBe(404);
    expectNothingWritten();
  });

  it('lets a member read their own key share', async () => {
    state.userId = 'member';
    const response = await call({ method: 'GET', path: 'key-share', adminOnly: false });
    expect(response.statusCode).toBe(200);
  });

  it.each(['owner', 'admin'])('lets the %s list pending members and grant a share', async (id) => {
    state.userId = id;
    mockPrisma.workspaceKeyShare.findMany.mockResolvedValue([]);
    // The new member has no share yet
    mockPrisma.workspaceKeyShare.findUnique.mockResolvedValue(null);
    mockPrisma.workspaceKeyShare.create.mockResolvedValue(share);
    mockPrisma.organizationMember.findMany.mockResolvedValue([
      {
        userId: 'member',
        user: { email: 'new@example.com', name: 'N', encryption: { publicKey: 'new-key' } },
      },
    ]);

    const list = await call({ method: 'GET', path: 'pending-members', adminOnly: true });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toEqual([
      expect.objectContaining({ publicKey: 'new-key', hasEncryptionSetup: true }),
    ]);
    const grant = await call(ROUTES.find((r) => r.method === 'POST' && r.path === 'key-shares')!);
    expect(grant.statusCode).toBe(201);
  });
});
