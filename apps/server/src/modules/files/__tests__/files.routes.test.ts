import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock auth middleware
vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: vi.fn(async (request: { user: { id: string; email: string; name: string } }) => {
    request.user = { id: 'user-123', email: 'test@example.com', name: 'Test User' };
  }),
}));

vi.mock('../../organizations/organizations.middleware.js', () => ({
  requireOrgAccess: vi.fn(
    async (request: { organizationId: string; membership?: { role: string } }) => {
      request.organizationId = 'org-123';
      request.membership = { role: member.role };
    }
  ),
}));

// Mock service
const { mockService, resetMocks, member } = vi.hoisted(() => {
  const member = { role: 'MEMBER' };
  const mockService = {
    uploadFile: vi.fn(),
    uploadFileOnce: vi.fn(),
    getFile: vi.fn(),
    downloadFile: vi.fn(),
    listFiles: vi.fn(),
    deleteFile: vi.fn(),
    getUploadLimits: vi.fn(),
  };

  function resetMocks() {
    Object.values(mockService).forEach((mock) => mock.mockReset());
  }

  return { mockService, resetMocks, member };
});

vi.mock('../files.service.js', () => mockService);

import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { filesRoutes } from '../files.routes.js';

describe('Files Routes', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    resetMocks();
    member.role = 'MEMBER';
    app = Fastify();
    app.decorateRequest('user', null);
    app.decorateRequest('organizationId', null);
    await app.register(multipart, { limits: { fileSize: 10485760 } });
    await app.register(filesRoutes, { prefix: '/organizations/:orgId/files' });
    await app.ready();
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await app.close();
  });

  // ===========================================
  // POST / — Upload file
  // ===========================================

  describe('POST /organizations/:orgId/files', () => {
    it('should upload a file via multipart and return 201', async () => {
      const mockFile = {
        id: 'file-1',
        organizationId: 'org-123',
        pageId: null,
        name: 'abc123.pdf',
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        storageType: 'LOCAL',
        storagePath: 'org-123/abc123.pdf',
        url: '/uploads/org-123/abc123.pdf',
        uploadedById: 'user-123',
        createdAt: new Date().toISOString(),
      };
      mockService.uploadFile.mockResolvedValue(mockFile);

      const form = buildMultipartBody('document.pdf', 'application/pdf', 'pdf-content');

      const response = await app.inject({
        method: 'POST',
        url: '/organizations/org-123/files',
        headers: form.headers,
        payload: form.body,
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.file.originalName).toBe('document.pdf');
    });
  });

  describe('POST /organizations/:orgId/files, the fields of an encrypted workspace', () => {
    function send(fields: Record<string, string>, headers: Record<string, string> = {}) {
      const form = buildMultipartBody('photo.png', 'image/png', 'bytes', fields);
      return app.inject({
        method: 'POST',
        url: '/organizations/org-123/files',
        headers: { ...form.headers, ...headers },
        payload: form.body,
      });
    }
    beforeEach(() => {
      mockService.uploadFile.mockResolvedValue({ id: 'file-1', encrypted: true });
      mockService.uploadFileOnce.mockResolvedValue({ status: 201, body: { file: {} } });
    });

    it('passes the flag on and returns it with the file', async () => {
      const response = await send({ encrypted: 'true', pageId: 'page-1' });
      expect(response.statusCode).toBe(201);
      expect(JSON.parse(response.body).data.file.encrypted).toBe(true);
      expect(mockService.uploadFile.mock.calls[0]![3]).toEqual({
        encrypted: true,
        pageId: 'page-1',
      });
    });

    it('passes the flag on with an Idempotency-Key', async () => {
      await send({ encrypted: 'true' }, { 'idempotency-key': 'upload-key-0001' });
      expect(mockService.uploadFileOnce.mock.calls[0]![4]).toEqual({ encrypted: true });
    });

    it.each([{ encrypted: 'yes' }, { encrypted: '' }, { purpose: 'cover' }])(
      'refuses the field value %o',
      async (fields) => {
        const response = await send(fields);
        expect(response.statusCode).toBe(400);
        expect(JSON.parse(response.body).error.code).toBe('VALIDATION_ERROR');
        expect(mockService.uploadFile).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['MEMBER', undefined],
      ['ADMIN', { logo: true }],
      ['OWNER', { logo: true }],
    ])('takes purpose=logo of a member with the role %s as %o', async (role, options) => {
      member.role = role;
      await send({ purpose: 'logo' });
      expect(mockService.uploadFile.mock.calls[0]![3]).toEqual(options);
    });

    it('answers 422 FILE_NOT_ENCRYPTED', async () => {
      mockService.uploadFile.mockRejectedValue(new Error('FILE_NOT_ENCRYPTED'));
      const response = await send({});
      expect(response.statusCode).toBe(422);
      expect(JSON.parse(response.body).error.code).toBe('FILE_NOT_ENCRYPTED');
    });

    it('answers 413 when the multipart limit cuts the file off', async () => {
      const form = buildMultipartBody('big.png', 'image/png', 'x'.repeat(10485761));
      const response = await app.inject({
        method: 'POST',
        url: '/organizations/org-123/files',
        headers: form.headers,
        payload: form.body,
      });
      expect(response.statusCode).toBe(413);
      expect(JSON.parse(response.body).error.code).toBe('FILE_TOO_LARGE');
    });
  });

  describe('GET /organizations/:orgId/files/limits', () => {
    it('returns the limits, not a file with that id', async () => {
      mockService.getUploadLimits.mockReturnValue({ maxFileSize: 10485760 });
      const response = await app.inject({ url: '/organizations/org-123/files/limits' });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).data).toEqual({ limits: { maxFileSize: 10485760 } });
      expect(mockService.getFile).not.toHaveBeenCalled();
    });
  });

  describe('POST /organizations/:orgId/files with an Idempotency-Key', () => {
    it('uploads once with the key and sends the stored status and body', async () => {
      mockService.uploadFileOnce.mockResolvedValue({
        status: 201,
        body: { file: { id: 'file-1', originalName: 'photo.png' } },
      });
      const form = buildMultipartBody('photo.png', 'image/png', 'png-content');

      const response = await app.inject({
        method: 'POST',
        url: '/organizations/org-123/files',
        headers: { ...form.headers, 'idempotency-key': 'upload-key-0001' },
        payload: form.body,
      });

      expect(response.statusCode).toBe(201);
      expect(JSON.parse(response.body).data.file.id).toBe('file-1');
      expect(mockService.uploadFileOnce).toHaveBeenCalledWith(
        'org-123',
        'user-123',
        expect.objectContaining({ originalName: 'photo.png' }),
        'upload-key-0001',
        undefined
      );
      expect(mockService.uploadFile).not.toHaveBeenCalled();
    });

    it('refuses a malformed key before it reads the file', async () => {
      const form = buildMultipartBody('photo.png', 'image/png', 'png-content');

      const response = await app.inject({
        method: 'POST',
        url: '/organizations/org-123/files',
        headers: { ...form.headers, 'idempotency-key': 'bad key!' },
        payload: form.body,
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error.code).toBe('INVALID_IDEMPOTENCY_KEY');
      expect(mockService.uploadFileOnce).not.toHaveBeenCalled();
    });

    it.each([
      ['FILE_UPLOAD_IN_PROGRESS', 409],
      ['IDEMPOTENCY_KEY_REUSED', 422],
      ['PAGE_NOT_FOUND', 404],
    ])('maps %s to %i', async (code, status) => {
      mockService.uploadFileOnce.mockRejectedValue(new Error(code));
      const form = buildMultipartBody('photo.png', 'image/png', 'png-content');

      const response = await app.inject({
        method: 'POST',
        url: '/organizations/org-123/files',
        headers: { ...form.headers, 'idempotency-key': 'upload-key-0001' },
        payload: form.body,
      });

      expect(response.statusCode).toBe(status);
      expect(JSON.parse(response.body).error.code).toBe(code);
    });
  });

  // ===========================================
  // GET / — List files
  // ===========================================

  describe('GET /organizations/:orgId/files', () => {
    it('should return files list with 200', async () => {
      const mockFiles = [
        {
          id: 'file-1',
          organizationId: 'org-123',
          name: 'abc.pdf',
          originalName: 'document.pdf',
          mimeType: 'application/pdf',
          size: 1024,
          createdAt: new Date().toISOString(),
        },
      ];
      mockService.listFiles.mockResolvedValue(mockFiles);

      const response = await app.inject({
        method: 'GET',
        url: '/organizations/org-123/files',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.files).toHaveLength(1);
    });

    it('should pass pageId filter when provided', async () => {
      mockService.listFiles.mockResolvedValue([]);

      await app.inject({
        method: 'GET',
        url: '/organizations/org-123/files?pageId=page-1',
      });

      expect(mockService.listFiles).toHaveBeenCalledWith('org-123', { pageId: 'page-1' });
    });
  });

  // ===========================================
  // GET /:fileId — Get file metadata
  // ===========================================

  describe('GET /organizations/:orgId/files/:fileId', () => {
    it('should return file metadata with 200', async () => {
      const mockFile = {
        id: 'file-1',
        organizationId: 'org-123',
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 1024,
      };
      mockService.getFile.mockResolvedValue(mockFile);

      const response = await app.inject({
        method: 'GET',
        url: '/organizations/org-123/files/file-1',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.file.id).toBe('file-1');
    });

    it('should return 404 for non-existent file', async () => {
      mockService.getFile.mockRejectedValue(new Error('FILE_NOT_FOUND'));

      const response = await app.inject({
        method: 'GET',
        url: '/organizations/org-123/files/nonexistent',
      });

      expect(response.statusCode).toBe(404);
    });
  });

  // ===========================================
  // GET /:fileId/download — Download file
  // ===========================================

  describe('GET /organizations/:orgId/files/:fileId/download', () => {
    it('should return file binary with 200', async () => {
      const content = Buffer.from('file content');
      mockService.downloadFile.mockResolvedValue({
        buffer: content,
        mimeType: 'application/pdf',
        filename: 'document.pdf',
      });

      const response = await app.inject({
        method: 'GET',
        url: '/organizations/org-123/files/file-1/download',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/pdf');
      expect(response.headers['content-disposition']).toContain('document.pdf');
    });
  });

  // ===========================================
  // DELETE /:fileId — Delete file
  // ===========================================

  describe('DELETE /organizations/:orgId/files/:fileId', () => {
    it('should delete file and return 200', async () => {
      mockService.deleteFile.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'DELETE',
        url: '/organizations/org-123/files/file-1',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(mockService.deleteFile).toHaveBeenCalledWith('org-123', 'file-1', 'user-123');
    });
  });
});

// ===========================================
// HELPER: Build multipart body
// ===========================================

function buildMultipartBody(
  filename: string,
  contentType: string,
  content: string,
  /** Fields sent before the file. */
  fields: Record<string, string> = {}
): { headers: Record<string, string>; body: string } {
  const boundary = '---boundary123';
  const body = [
    ...Object.entries(fields).flatMap(([name, value]) => [
      `--${boundary}`,
      `Content-Disposition: form-data; name="${name}"`,
      '',
      value,
    ]),
    `--${boundary}`,
    `Content-Disposition: form-data; name="file"; filename="${filename}"`,
    `Content-Type: ${contentType}`,
    '',
    content,
    `--${boundary}--`,
    '',
  ].join('\r\n');

  return {
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
  };
}
