// The Markdown converter routes refuse an encrypted workspace (LD-20.1)
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ isEncrypted: false }));

vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: vi.fn(async (request: { user: unknown }) => {
    request.user = { id: 'user-123', email: 'test@example.com', name: 'Test User' };
  }),
}));

vi.mock('../../organizations/organizations.middleware.js', () => ({
  requireOrgAccess: vi.fn(
    async (request: {
      organizationId: string;
      organization: { id: string; isEncrypted: boolean };
    }) => {
      request.organizationId = 'org-123';
      request.organization = { id: 'org-123', isEncrypted: state.isEncrypted };
    }
  ),
}));

import Fastify from 'fastify';
import { markdownRoutes } from '../markdown.routes.js';

const URL = '/organizations/org-123/pages/page-123/markdown';
const CALLS = [
  { method: 'GET' as const, url: `${URL}?html=${encodeURIComponent('<p>Secret</p>')}` },
  { method: 'POST' as const, url: URL, payload: { markdown: '# Secret' } },
  { method: 'POST' as const, url: `${URL}/import`, payload: { markdown: '# Secret' } },
];

describe('Markdown routes', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify();
    app.decorateRequest('user', null);
    app.decorateRequest('organizationId', null);
    app.decorateRequest('organization', null);
    await app.register(markdownRoutes, { prefix: URL });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it.each(CALLS)('$method $url is refused in an encrypted workspace', async (call) => {
    state.isEncrypted = true;

    const response = await app.inject(call);

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('ENCRYPTED_ORG');
    expect(response.body).not.toContain('Secret');
  });

  it.each(CALLS)('$method $url converts in a plain workspace (no change)', async (call) => {
    state.isEncrypted = false;

    const response = await app.inject(call);

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toBeDefined();
  });
});
