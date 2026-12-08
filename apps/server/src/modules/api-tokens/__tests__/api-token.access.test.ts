/**
 * Which routes accept an API token (Authorization: Bearer). Uses the real buildApp(),
 * so every plugin, hook and route flag is the production one. Prisma is an in-memory
 * fake and no database is used.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import type { Mock } from 'vitest';

type FakeModel = Record<string, Mock>;

const { fakePrisma, models, emptyResult } = vi.hoisted(() => {
  const models = new Map<string, FakeModel>();

  /** What an empty database answers */
  function emptyResult(method: string): unknown {
    if (method === 'findMany' || method === 'groupBy') return [];
    if (method === 'count') return 0;
    return null;
  }

  function model(name: string): FakeModel {
    const existing = models.get(name);
    if (existing) return existing;
    const methods: FakeModel = {};
    const proxy = new Proxy(methods, {
      get(target, method) {
        if (typeof method !== 'string' || method === 'then') return undefined;
        target[method] ??= vi.fn(async () => emptyResult(method));
        return target[method];
      },
    });
    models.set(name, proxy);
    return proxy;
  }

  const fakePrisma: Record<string, unknown> = new Proxy(
    {},
    {
      get(_target, name) {
        if (typeof name !== 'string' || name === 'then') return undefined;
        if (name === '$transaction') {
          return async (arg: unknown) =>
            typeof arg === 'function' ? arg(fakePrisma) : Promise.all(arg as unknown[]);
        }
        if (name.startsWith('$')) return vi.fn(async () => null);
        return model(name);
      },
    }
  );

  return { fakePrisma, models, emptyResult };
});

const { mockValidateToken, mockGetSessionByToken } = vi.hoisted(() => ({
  mockValidateToken: vi.fn(),
  mockGetSessionByToken: vi.fn(),
}));

vi.mock('../../../lib/prisma.js', () => ({ prisma: fakePrisma }));

vi.mock('../../../services/session.service.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    getSessionByToken: mockGetSessionByToken,
    touchSession: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../api-token.service.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, validateToken: mockValidateToken };
});

import { buildApp } from '../../../app.js';

const ORG = '/api/v1/organizations/org-1';
const tokenUser = { id: 'user-1', email: 'token@example.com', name: 'Token', deletedAt: null };
const sessionUser = { id: 'user-1', email: 'token@example.com', name: 'Token', deletedAt: null };

/** Codes that mean the caller was refused before the route ran */
const AUTH_REFUSALS = [
  'UNAUTHORIZED',
  'INVALID_TOKEN',
  'SESSION_REQUIRED',
  'ACCOUNT_DELETED',
  'CSRF_VALIDATION_FAILED',
];

interface Call {
  method: HTTPMethods;
  url: string;
  payload?: Record<string, unknown>;
}

/** Every call that packages/mcp-server makes */
const MCP_ROUTES: Call[] = [
  { method: 'GET', url: '/api/v1/auth/me' },
  { method: 'PATCH', url: '/api/v1/auth/profile', payload: { name: 'New name' } },
  { method: 'GET', url: '/api/v1/organizations' },
  { method: 'GET', url: ORG },
  { method: 'GET', url: `${ORG}/members` },
  { method: 'POST', url: `${ORG}/invites`, payload: { email: 'new@example.com' } },
  { method: 'GET', url: `${ORG}/pages` },
  { method: 'POST', url: `${ORG}/pages`, payload: { title: 'Page' } },
  { method: 'GET', url: `${ORG}/pages/page-1` },
  { method: 'PATCH', url: `${ORG}/pages/page-1`, payload: { title: 'Renamed' } },
  { method: 'DELETE', url: `${ORG}/pages/page-1` },
  { method: 'GET', url: `${ORG}/pages/page-1/ancestors` },
  { method: 'POST', url: `${ORG}/pages/page-1/duplicate` },
  { method: 'POST', url: `${ORG}/pages/page-1/move`, payload: { parentId: null } },
  { method: 'POST', url: `${ORG}/pages/page-1/restore` },
  { method: 'GET', url: `${ORG}/trash` },
  { method: 'DELETE', url: `${ORG}/trash/page-1` },
  { method: 'GET', url: `${ORG}/databases` },
  { method: 'POST', url: `${ORG}/databases`, payload: { name: 'Tasks' } },
  { method: 'GET', url: `${ORG}/databases/db-1` },
  { method: 'PATCH', url: `${ORG}/databases/db-1`, payload: { name: 'Renamed' } },
  { method: 'DELETE', url: `${ORG}/databases/db-1` },
  { method: 'POST', url: `${ORG}/databases/db-1/properties`, payload: { name: 'P', type: 'TEXT' } },
  { method: 'PATCH', url: `${ORG}/databases/db-1/properties/prop-1`, payload: { name: 'Q' } },
  { method: 'DELETE', url: `${ORG}/databases/db-1/properties/prop-1` },
  { method: 'POST', url: `${ORG}/databases/db-1/rows`, payload: { cells: {} } },
  { method: 'PATCH', url: `${ORG}/databases/db-1/rows/row-1`, payload: { cells: {} } },
  { method: 'DELETE', url: `${ORG}/databases/db-1/rows/row-1` },
  { method: 'GET', url: `${ORG}/files` },
  { method: 'GET', url: `${ORG}/files/file-1` },
  { method: 'DELETE', url: `${ORG}/files/file-1` },
  { method: 'GET', url: `${ORG}/search?q=notes` },
];

/** A sample of the routes that only a signed-in browser session may call */
const SESSION_ONLY_ROUTES: Call[] = [
  { method: 'GET', url: '/api/v1/api-tokens' },
  { method: 'POST', url: '/api/v1/api-tokens', payload: { name: 'Another token' } },
  { method: 'GET', url: '/api/v1/encryption/status' },
  { method: 'POST', url: '/api/v1/gdpr/delete-account', payload: {} },
  { method: 'GET', url: '/api/v1/admin/stats' },
  { method: 'GET', url: '/api/v1/admin/backups/' },
  { method: 'GET', url: '/api/v1/auth/sessions' },
  { method: 'GET', url: '/api/v1/auth/ws-token' },
  { method: 'POST', url: '/api/v1/auth/logout' },
  { method: 'GET', url: '/api/v1/notifications' },
  { method: 'PATCH', url: ORG, payload: { name: 'Renamed' } },
  { method: 'DELETE', url: ORG },
  { method: 'PATCH', url: `${ORG}/members/member-1`, payload: { role: 'ADMIN' } },
  { method: 'GET', url: `${ORG}/invites` },
  { method: 'GET', url: `${ORG}/favorites` },
  { method: 'GET', url: `${ORG}/databases/db-1/automations` },
  { method: 'GET', url: `${ORG}/webhooks` },
  { method: 'GET', url: `${ORG}/backups` },
];

describe('API token access', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    for (const model of models.values()) {
      for (const [method, fn] of Object.entries(model)) {
        fn.mockReset().mockResolvedValue(emptyResult(method));
      }
    }
    mockValidateToken.mockReset().mockResolvedValue({ user: tokenUser, apiTokenId: 'tok-1' });
    mockGetSessionByToken
      .mockReset()
      .mockResolvedValue({ id: 'session-1', userId: 'user-1', user: sessionUser });
    const org = models.get('organization') ?? (fakePrisma.organization as FakeModel);
    const member = models.get('organizationMember') ?? (fakePrisma.organizationMember as FakeModel);
    org.findFirst!.mockResolvedValue({ id: 'org-1', name: 'Org', deletedAt: null });
    member.findUnique!.mockResolvedValue({
      id: 'member-0',
      organizationId: 'org-1',
      userId: 'user-1',
      role: 'OWNER',
    });
  });

  describe.each(MCP_ROUTES)('$method $url', ({ method, url, payload }) => {
    it('accepts a valid API token', async () => {
      const response = await app.inject({
        method,
        url,
        payload,
        headers: { authorization: 'Bearer ld_good' },
      });

      expect(mockValidateToken).toHaveBeenCalledWith('ld_good');
      expect(AUTH_REFUSALS).not.toContain(
        response.json<{ error?: { code?: string } }>().error?.code
      );
      expect(mockGetSessionByToken).not.toHaveBeenCalled();
    });

    it('refuses an invalid, expired or deleted-user token with 401, even with a valid cookie', async () => {
      mockValidateToken.mockResolvedValue(null);

      const response = await app.inject({
        method,
        url,
        payload,
        headers: { authorization: 'Bearer ld_bad' },
        cookies: { session_token: 'valid-session' },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('INVALID_TOKEN');
      expect(mockGetSessionByToken).not.toHaveBeenCalled();
    });
  });

  describe.each(SESSION_ONLY_ROUTES)('$method $url', ({ method, url, payload }) => {
    it('refuses an API token with 403 SESSION_REQUIRED, even with a valid cookie and no CSRF token', async () => {
      const response = await app.inject({
        method,
        url,
        payload,
        headers: { authorization: 'Bearer ld_good' },
        cookies: { session_token: 'valid-session' },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('SESSION_REQUIRED');
      expect(mockGetSessionByToken).not.toHaveBeenCalled();
    });
  });

  it('GET /auth/me answers 200 with the token owner and no password hash', async () => {
    const users = fakePrisma.user as FakeModel;
    users.findUnique!.mockResolvedValue({
      ...tokenUser,
      emailVerified: true,
      emailVerifiedAt: null,
      avatarUrl: null,
      locale: 'en',
      isSuperAdmin: false,
      onboardingCompletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      passwordHash: 'secret-hash',
    });
    (fakePrisma.organizationMember as FakeModel).findMany!.mockResolvedValue([]);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: 'Bearer ld_good' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().data.user.id).toBe('user-1');
    expect(response.body).not.toContain('secret-hash');
  });

  it('a session cookie with no Authorization header still works on session-only routes', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications/unread-count',
      cookies: { session_token: 'valid-session' },
    });

    expect(AUTH_REFUSALS).not.toContain(response.json<{ error?: { code?: string } }>().error?.code);
    expect(mockGetSessionByToken).toHaveBeenCalledWith('valid-session');
    expect(mockValidateToken).not.toHaveBeenCalled();
  });
});
