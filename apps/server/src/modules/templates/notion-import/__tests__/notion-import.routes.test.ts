import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../auth/auth.middleware.js', () => ({
  requireAuth: vi.fn(async (request: { user: unknown }) => {
    request.user = { id: 'user-1', email: 'a@example.com', name: 'A' };
  }),
}));
vi.mock('../../../organizations/organizations.middleware.js', () => ({
  requireOrgAccess: vi.fn(async () => undefined),
}));
vi.mock('../../templates.service.js', () => ({}));
vi.mock('../../templates-seed.service.js', () => ({ seedBuiltInTemplates: vi.fn() }));

const { importMock } = vi.hoisted(() => ({ importMock: vi.fn() }));
vi.mock('../notion-import.service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  importNotionTemplates: importMock,
}));

import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { templatesRoutes } from '../../templates.routes.js';
import { NotionImportError } from '../notion-import.service.js';
import { ZipImportError } from '../zip-reader.js';

const URL = '/organizations/org-1/templates/import/notion';
const KEY = '0b6f3c1e-9d7a-4f8e-a2b1-3c4d5e6f7a8b';

function multipartBody(content: Buffer, filename = 'export.zip') {
  const boundary = '----notion-test';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      'Content-Type: application/zip\r\n\r\n'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, content, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

describe('POST /templates/import/notion', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    importMock.mockReset();
    app = Fastify();
    app.decorateRequest('user', null);
    app.decorateRequest('organizationId', null);
    await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024 } });
    await app.register(templatesRoutes, { prefix: '/organizations/:orgId/templates' });
    await app.ready();
  });

  afterEach(() => app.close());

  const send = (body: ReturnType<typeof multipartBody>, key: string | null = KEY) =>
    app.inject({
      method: 'POST',
      url: URL,
      payload: body.payload,
      headers: { ...body.headers, ...(key ? { 'idempotency-key': key } : {}) },
    });

  it('returns the import result with 201', async () => {
    const body = { templates: [{ id: 't1', name: 'Weekly Plan' }], summary: { pages: 1 } };
    importMock.mockResolvedValue({ status: 201, body });
    const res = await send(multipartBody(Buffer.from('PK\x03\x04zip')));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ success: true, data: body });
    expect(importMock).toHaveBeenCalledWith('org-1', 'user-1', expect.any(Buffer), KEY);
  });

  it('refuses a request with no Idempotency-Key', async () => {
    const res = await send(multipartBody(Buffer.from('x')), null);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(importMock).not.toHaveBeenCalled();
  });

  it('refuses a request with no file', async () => {
    const res = await app.inject({
      method: 'POST',
      url: URL,
      payload: '--b--\r\n',
      headers: { 'content-type': 'multipart/form-data; boundary=b', 'idempotency-key': KEY },
    });
    expect(res.statusCode).toBe(400);
    expect(importMock).not.toHaveBeenCalled();
  });

  it('refuses a zip over 25 MB with 413, above the normal 10 MB upload limit', async () => {
    const res = await send(multipartBody(Buffer.alloc(25 * 1024 * 1024 + 1)));
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('ZIP_TOO_LARGE');
    expect(importMock).not.toHaveBeenCalled();
  });

  it('accepts a zip between 10 and 25 MB', async () => {
    importMock.mockResolvedValue({ status: 201, body: { templates: [], summary: {} } });
    const res = await send(multipartBody(Buffer.alloc(12 * 1024 * 1024)));
    expect(res.statusCode).toBe(201);
  });

  it.each([
    [new ZipImportError('NOT_A_ZIP', 'The file is not a zip archive'), 400],
    [new ZipImportError('ZIP_UNSAFE_PATH', 'Unsafe path in zip: "../x"'), 400],
    [new ZipImportError('ZIP_TOO_LARGE', 'too big'), 413],
    [new NotionImportError('ENCRYPTED_ORG', 'encrypted'), 403],
    [new NotionImportError('NO_PAGES', 'no pages'), 422],
    [new NotionImportError('IMPORT_IN_PROGRESS', 'running'), 409],
    [new NotionImportError('IDEMPOTENCY_KEY_REUSED', 'reused'), 422],
  ])('maps %s to a clean %i error', async (error, status) => {
    importMock.mockRejectedValue(error);
    const res = await send(multipartBody(Buffer.from('x')));
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({
      success: false,
      error: { code: error.code, message: error.message },
    });
  });

  it('maps an image the files service refuses to 400', async () => {
    importMock.mockRejectedValue(new Error('FILE_TYPE_NOT_ALLOWED'));
    const res = await send(multipartBody(Buffer.from('x')));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('FILE_TYPE_NOT_ALLOWED');
  });
});
