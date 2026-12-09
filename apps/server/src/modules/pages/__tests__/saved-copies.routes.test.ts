// The saved copy routes (LD-37.1) and the reason of a device copy: status codes, headers, validation
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';

const { savedCopies, deviceCopies } = vi.hoisted(() => ({
  savedCopies: { listSavedCopies: vi.fn(), readSavedCopy: vi.fn(), isVisibleTo: vi.fn() },
  deviceCopies: { storeDeviceCopy: vi.fn() },
}));

vi.mock('../saved-copy.service.js', () => savedCopies);
vi.mock('../device-copy.service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  storeDeviceCopy: deviceCopies.storeDeviceCopy,
}));
vi.mock('../../permissions/permissions.service.js', () => ({
  withCanEdit: vi.fn(async (page: object) => ({ ...page, canEdit: true })),
}));
vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: vi.fn(async (request: { user: { id: string } }) => {
    request.user = { id: 'user-123' };
  }),
}));
vi.mock('../../organizations/organizations.middleware.js', () => ({
  requireOrgAccess: vi.fn(async (request: { organizationId: string }) => {
    request.organizationId = 'org-123';
  }),
}));

import Fastify from 'fastify';
import { pagesRoutes } from '../pages.routes.js';

const base = '/organizations/org-123/pages/page-1';

describe('saved copy routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorateRequest('organizationId', null);
    app.decorateRequest('sessionToken', null);
    await app.register(pagesRoutes, { prefix: '/organizations/:orgId/pages' });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => vi.clearAllMocks());

  it('lists the copies with no-store', async () => {
    savedCopies.listSavedCopies.mockResolvedValue([{ id: 'copy-1' }]);

    const response = await app.inject({ method: 'GET', url: `${base}/saved-copies` });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ success: true, data: { copies: [{ id: 'copy-1' }] } });
    expect(savedCopies.listSavedCopies).toHaveBeenCalledWith('org-123', 'page-1', 'user-123');
  });

  it('reads one copy with no-store', async () => {
    savedCopies.readSavedCopy.mockResolvedValue({ format: 'HTML_PLAIN', payload: 'PHA+' });

    const response = await app.inject({ method: 'GET', url: `${base}/saved-copies/copy-1` });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().data).toEqual({ format: 'HTML_PLAIN', payload: 'PHA+' });
    expect(savedCopies.readSavedCopy).toHaveBeenCalledWith(
      'org-123',
      'page-1',
      'copy-1',
      'user-123'
    );
  });

  it.each([
    ['SAVED_COPY_NOT_FOUND', 404],
    ['SAVED_COPY_UNREADABLE', 422],
    ['PAGE_READ_ONLY', 403],
    ['PAGE_NO_ACCESS', 403],
    ['PAGE_NOT_FOUND', 404],
    ['PAGE_IN_TRASH', 400],
  ])('maps %s to %i', async (code, status) => {
    savedCopies.readSavedCopy.mockRejectedValue(new Error(code));
    savedCopies.listSavedCopies.mockRejectedValue(new Error(code));

    const read = await app.inject({ method: 'GET', url: `${base}/saved-copies/copy-1` });
    const list = await app.inject({ method: 'GET', url: `${base}/saved-copies` });

    expect(read.statusCode).toBe(status);
    expect(read.json().error.code).toBe(code);
    expect(list.statusCode).toBe(status);
  });

  describe('reason of a device copy', () => {
    const body = { format: 'YJS_PLAIN', payload: 'AAA=', deviceLabel: 'Firefox' };

    it('passes RESTORE to the service', async () => {
      deviceCopies.storeDeviceCopy.mockResolvedValue({ created: true, id: 'c', contentHash: 'h' });

      const response = await app.inject({
        method: 'POST',
        url: `${base}/device-copies`,
        payload: { ...body, reason: 'RESTORE' },
      });

      expect(response.statusCode).toBe(201);
      expect(deviceCopies.storeDeviceCopy).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'RESTORE', userId: 'user-123' })
      );
    });

    it('refuses a reason the browser may not set', async () => {
      const response = await app.inject({
        method: 'POST',
        url: `${base}/device-copies`,
        payload: { ...body, reason: 'ADOPTION' },
      });

      expect(response.statusCode).toBe(400);
      expect(deviceCopies.storeDeviceCopy).not.toHaveBeenCalled();
    });

    it('answers a view-only member with PAGE_READ_ONLY', async () => {
      deviceCopies.storeDeviceCopy.mockRejectedValue(new Error('PAGE_READ_ONLY'));

      const response = await app.inject({
        method: 'POST',
        url: `${base}/device-copies`,
        payload: { ...body, reason: 'RESTORE' },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('PAGE_READ_ONLY');
    });
  });
});
