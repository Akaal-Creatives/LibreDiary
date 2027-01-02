import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, mockStorageProvider, mockIdempotency, resetMocks } = vi.hoisted(() => {
  const mockPrismaFile = {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
    aggregate: vi.fn(),
  };

  const mockPrisma = {
    file: mockPrismaFile,
    organization: { findUnique: vi.fn(async () => ({ isEncrypted: false })) },
    page: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: 'page-1' })) },
    pagePermission: { findFirst: vi.fn(async () => null) },
    organizationMember: { findUnique: vi.fn(async () => ({ role: 'MEMBER' })) },
    $transaction: vi.fn((work: (tx: unknown) => unknown): unknown => work(mockPrisma)),
    $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
  };

  const mockIdempotency = {
    claimIdempotencyKey: vi.fn(),
    hashRequest: vi.fn(),
    markIdempotencySucceeded: vi.fn(),
    releaseIdempotencyKey: vi.fn(),
  };

  const mockStorageProvider = {
    upload: vi.fn(),
    download: vi.fn(),
    delete: vi.fn(),
    exists: vi.fn(),
    getUrl: vi.fn(),
    testConnection: vi.fn(),
  };

  function resetMocks() {
    Object.values(mockPrismaFile).forEach((m) => m.mockReset());
    Object.values(mockStorageProvider).forEach((m) => m.mockReset());
    Object.values(mockIdempotency).forEach((m) => m.mockReset());
    mockPrisma.$transaction.mockReset();
    mockPrisma.organization.findUnique.mockReset();
    mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: false });
    mockPrisma.page.findFirst.mockReset();
    mockPrisma.page.findFirst.mockResolvedValue({ id: 'page-1' });
  }

  return { mockPrisma, mockStorageProvider, mockIdempotency, resetMocks };
});

vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));

vi.mock('../../../utils/idempotency.js', () => mockIdempotency);

vi.mock('../storage/index.js', () => ({
  getStorageProvider: () => mockStorageProvider,
}));

vi.mock('../../../config/index.js', () => ({
  env: {
    STORAGE_TYPE: 'LOCAL',
    STORAGE_MAX_FILE_SIZE: 10485760,
    STORAGE_LOCAL_PATH: './uploads',
  },
}));

import { FILE_ENVELOPE_OVERHEAD } from '@librediary/shared/utils';
import { generateKey, sealFile } from '@librediary/shared/crypto';
import {
  uploadFile,
  uploadFileOnce,
  getFile,
  downloadFile,
  listFiles,
  deleteFile,
  getStorageInfo,
  testStorageConnection,
} from '../files.service.js';

describe('Files Service', () => {
  beforeEach(() => {
    resetMocks();
  });

  // ===========================================
  // UPLOAD FILE
  // ===========================================

  describe('files of an encrypted workspace', () => {
    // A whole image of one pixel: the type detection reads the first chunk too
    const PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const LIMIT = 10485760;

    function upload(buffer: Buffer, originalName = 'photo.png', mimeType = 'image/png') {
      return { buffer, originalName, mimeType, size: buffer.length };
    }
    async function sealed(bytes: Uint8Array = PNG) {
      return Buffer.from(await sealFile(bytes, await generateKey(), 'org-1'));
    }

    beforeEach(() => {
      mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });
      mockStorageProvider.upload.mockResolvedValue('org-1/x.png');
      mockStorageProvider.getUrl.mockResolvedValue('/uploads/org-1/x.png');
      mockPrisma.file.create.mockImplementation(async ({ data }) => data);
    });

    it('stores a sealed file with the flag and the type that the client gave', async () => {
      const data = upload(await sealed());
      const file = await uploadFile('org-1', 'user-1', data, { encrypted: true });

      expect(file).toMatchObject({ encrypted: true, mimeType: 'image/png', size: data.size });
      const stored = mockStorageProvider.upload.mock.calls[0]![1] as Buffer;
      expect(stored).toEqual(data.buffer);
      expect(stored.subarray(0, 4)).not.toEqual(PNG.subarray(0, 4));
    });

    it.each([
      ['a readable file', undefined],
      ['a readable file with encrypted=false', { encrypted: false }],
      ['a readable file that claims to be encrypted', { encrypted: true }],
    ])('refuses %s and stores nothing', async (_name, options) => {
      await expect(uploadFile('org-1', 'user-1', upload(PNG), options)).rejects.toThrow(
        'FILE_NOT_ENCRYPTED'
      );
      expect(mockStorageProvider.upload).not.toHaveBeenCalled();
      expect(mockPrisma.file.create).not.toHaveBeenCalled();
    });

    it('refuses a readable file with an Idempotency-Key and claims no key', async () => {
      await expect(
        uploadFileOnce('org-1', 'user-1', upload(PNG), 'upload-key-0001')
      ).rejects.toThrow('FILE_NOT_ENCRYPTED');
      expect(mockIdempotency.claimIdempotencyKey).not.toHaveBeenCalled();
    });

    it('takes the workspace logo as a readable image', async () => {
      const file = await uploadFile('org-1', 'user-1', upload(PNG), { logo: true });
      expect(file).toMatchObject({ encrypted: false, mimeType: 'image/png' });
    });

    it('does not take another file, or a file of a page, as the logo', async () => {
      const text = upload(Buffer.from('secret notes'), 'notes.png', 'image/png');
      await expect(uploadFile('org-1', 'user-1', text, { logo: true })).rejects.toThrow(
        'FILE_NOT_ENCRYPTED'
      );
      await expect(
        uploadFile('org-1', 'user-1', upload(PNG), { logo: true, pageId: 'page-1' })
      ).rejects.toThrow('FILE_NOT_ENCRYPTED');
    });

    it('still blocks a dangerous name or claimed type of a sealed file', async () => {
      const bytes = await sealed();
      for (const data of [upload(bytes, 'run.sh'), upload(bytes, 'a.png', 'text/html')]) {
        await expect(uploadFile('org-1', 'user-1', data, { encrypted: true })).rejects.toThrow(
          'FILE_TYPE_NOT_ALLOWED'
        );
      }
    });

    it('allows for the envelope in the size limit, and for no more', async () => {
      const largest = await sealed(new Uint8Array(LIMIT));
      expect(largest.length).toBe(LIMIT + FILE_ENVELOPE_OVERHEAD);
      await expect(
        uploadFile('org-1', 'user-1', upload(largest), { encrypted: true })
      ).resolves.toBeDefined();

      const over = await sealed(new Uint8Array(LIMIT + 1));
      await expect(
        uploadFile('org-1', 'user-1', upload(over), { encrypted: true })
      ).rejects.toThrow('FILE_TOO_LARGE');
    });

    it('gives a plain workspace no part of that allowance', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: false });
      await expect(uploadFile('org-1', 'user-1', upload(Buffer.alloc(LIMIT + 1)))).rejects.toThrow(
        'FILE_TOO_LARGE'
      );
    });
  });

  describe('uploadFileOnce', () => {
    const png = {
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      originalName: 'photo.png',
      mimeType: 'image/png',
      size: 8,
    };
    const target = {
      organizationId: 'org-1',
      scope: 'file-upload:user-1',
      key: 'upload-key-0001',
    };

    beforeEach(() => {
      mockIdempotency.hashRequest.mockReturnValue('hash-1');
      mockIdempotency.releaseIdempotencyKey.mockResolvedValue(undefined);
      mockIdempotency.markIdempotencySucceeded.mockResolvedValue(undefined);
      mockPrisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(mockPrisma));
      mockStorageProvider.upload.mockResolvedValue('org-1/x.png');
      mockStorageProvider.getUrl.mockResolvedValue('/uploads/org-1/x.png');
      mockPrisma.file.create.mockResolvedValue({ id: 'file-1' });
    });

    it('stores the file and its response in one transaction', async () => {
      mockIdempotency.claimIdempotencyKey.mockResolvedValue({ outcome: 'run' });

      const result = await uploadFileOnce('org-1', 'user-1', png, 'upload-key-0001', {
        pageId: 'page-1',
      });

      expect(result).toEqual({ status: 201, body: { file: { id: 'file-1' } } });
      expect(mockIdempotency.hashRequest).toHaveBeenCalledWith(png.buffer, 'photo.png', 'page-1');
      expect(mockIdempotency.claimIdempotencyKey).toHaveBeenCalledWith(target, 'hash-1');
      expect(mockIdempotency.markIdempotencySucceeded).toHaveBeenCalledWith(
        mockPrisma,
        target,
        201,
        { file: { id: 'file-1' } }
      );
    });

    it('returns the first response to a retry and stores no second file', async () => {
      mockIdempotency.claimIdempotencyKey.mockResolvedValue({
        outcome: 'replay',
        status: 201,
        body: { file: { id: 'file-1' } },
      });

      const result = await uploadFileOnce('org-1', 'user-1', png, 'upload-key-0001');

      expect(result).toEqual({ status: 201, body: { file: { id: 'file-1' } } });
      expect(mockStorageProvider.upload).not.toHaveBeenCalled();
      expect(mockPrisma.file.create).not.toHaveBeenCalled();
    });

    it.each([
      ['in_progress', 'FILE_UPLOAD_IN_PROGRESS'],
      ['mismatch', 'IDEMPOTENCY_KEY_REUSED'],
    ])('refuses a %s claim with %s and stores nothing', async (outcome, code) => {
      mockIdempotency.claimIdempotencyKey.mockResolvedValue({ outcome });

      await expect(uploadFileOnce('org-1', 'user-1', png, 'upload-key-0001')).rejects.toThrow(code);
      expect(mockStorageProvider.upload).not.toHaveBeenCalled();
    });

    it('releases the key when the write fails, so the client can retry', async () => {
      mockIdempotency.claimIdempotencyKey.mockResolvedValue({ outcome: 'run' });
      mockPrisma.file.create.mockRejectedValue(new Error('db down'));

      await expect(uploadFileOnce('org-1', 'user-1', png, 'upload-key-0001')).rejects.toThrow(
        'db down'
      );
      expect(mockIdempotency.releaseIdempotencyKey).toHaveBeenCalledWith(target);
    });

    it('refuses a page that no longer exists with PAGE_NOT_FOUND and claims no key', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      await expect(
        uploadFileOnce('org-1', 'user-1', png, 'upload-key-0001', { pageId: 'page-gone' })
      ).rejects.toThrow('PAGE_NOT_FOUND');
      expect(mockPrisma.page.findFirst).toHaveBeenCalledWith({
        where: { id: 'page-gone', organizationId: 'org-1' },
        select: { id: true },
      });
      expect(mockIdempotency.claimIdempotencyKey).not.toHaveBeenCalled();
      expect(mockStorageProvider.upload).not.toHaveBeenCalled();
      expect(mockPrisma.file.create).not.toHaveBeenCalled();
    });

    it('checks the file before it claims the key', async () => {
      await expect(
        uploadFileOnce('org-1', 'user-1', { ...png, size: 10485761 }, 'upload-key-0001')
      ).rejects.toThrow('FILE_TOO_LARGE');
      expect(mockIdempotency.claimIdempotencyKey).not.toHaveBeenCalled();
    });
  });

  describe('uploadFile', () => {
    it('should store file via provider and create DB record', async () => {
      mockStorageProvider.upload.mockResolvedValue('org-1/abc123.pdf');
      mockStorageProvider.getUrl.mockResolvedValue('/uploads/org-1/abc123.pdf');
      mockPrisma.file.create.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        pageId: null,
        name: 'abc123.pdf',
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        storageType: 'LOCAL',
        storagePath: 'org-1/abc123.pdf',
        url: '/uploads/org-1/abc123.pdf',
        uploadedById: 'user-1',
        createdAt: new Date(),
      });

      const result = await uploadFile('org-1', 'user-1', {
        buffer: Buffer.from('pdf content'),
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 1024,
      });

      expect(mockStorageProvider.upload).toHaveBeenCalledTimes(1);
      expect(mockPrisma.file.create).toHaveBeenCalledTimes(1);
      expect(result.organizationId).toBe('org-1');
      expect(result.originalName).toBe('document.pdf');
    });

    it('should validate file size limit', async () => {
      await expect(
        uploadFile('org-1', 'user-1', {
          buffer: Buffer.alloc(20 * 1024 * 1024), // 20MB
          originalName: 'big-file.zip',
          mimeType: 'application/zip',
          size: 20 * 1024 * 1024,
        })
      ).rejects.toThrow('FILE_TOO_LARGE');
    });

    it('should generate unique storage key', async () => {
      mockStorageProvider.upload.mockResolvedValue('org-1/generated.pdf');
      mockStorageProvider.getUrl.mockResolvedValue('/uploads/org-1/generated.pdf');
      mockPrisma.file.create.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        pageId: null,
        name: expect.any(String),
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 512,
        storageType: 'LOCAL',
        storagePath: expect.any(String),
        url: expect.any(String),
        uploadedById: 'user-1',
        createdAt: new Date(),
      });

      await uploadFile('org-1', 'user-1', {
        buffer: Buffer.from('content'),
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 512,
      });

      const uploadCall = mockStorageProvider.upload.mock.calls[0];
      // Storage key should contain org ID and have an extension
      expect(uploadCall[0]).toMatch(/^org-1\/.+\.pdf$/);
    });

    it('should block files with dangerous extensions', async () => {
      await expect(
        uploadFile('org-1', 'user-1', {
          buffer: Buffer.from('malicious'),
          originalName: 'payload.exe',
          mimeType: 'application/octet-stream',
          size: 100,
        })
      ).rejects.toThrow('FILE_TYPE_NOT_ALLOWED');

      await expect(
        uploadFile('org-1', 'user-1', {
          buffer: Buffer.from('script'),
          originalName: 'hack.html',
          mimeType: 'text/html',
          size: 100,
        })
      ).rejects.toThrow('FILE_TYPE_NOT_ALLOWED');
    });

    it('should block files with dangerous extensions regardless of claimed MIME type', async () => {
      // Attacker renames .exe but claims it's an image
      await expect(
        uploadFile('org-1', 'user-1', {
          buffer: Buffer.from('MZ'), // PE header start
          originalName: 'innocent.bat',
          mimeType: 'image/jpeg',
          size: 100,
        })
      ).rejects.toThrow('FILE_TYPE_NOT_ALLOWED');
    });

    it('should block files with blocked client MIME type when magic bytes are undetectable', async () => {
      // Text-based files where file-type returns undefined — fallback to client MIME
      await expect(
        uploadFile('org-1', 'user-1', {
          buffer: Buffer.from('<script>alert("xss")</script>'),
          originalName: 'page.xhtml',
          mimeType: 'application/xhtml+xml',
          size: 100,
        })
      ).rejects.toThrow('FILE_TYPE_NOT_ALLOWED');
    });

    it('refuses a page that no longer exists with PAGE_NOT_FOUND and stores nothing', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      await expect(
        uploadFile(
          'org-1',
          'user-1',
          {
            buffer: Buffer.from('notes'),
            originalName: 'notes.txt',
            mimeType: 'text/plain',
            size: 5,
          },
          { pageId: 'page-gone' }
        )
      ).rejects.toThrow('PAGE_NOT_FOUND');
      expect(mockStorageProvider.upload).not.toHaveBeenCalled();
      expect(mockPrisma.file.create).not.toHaveBeenCalled();
    });

    it('should optionally associate file with a page', async () => {
      mockStorageProvider.upload.mockResolvedValue('org-1/abc.txt');
      mockStorageProvider.getUrl.mockResolvedValue('/uploads/org-1/abc.txt');
      mockPrisma.file.create.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        pageId: 'page-1',
        name: 'abc.txt',
        originalName: 'notes.txt',
        mimeType: 'text/plain',
        size: 100,
        storageType: 'LOCAL',
        storagePath: 'org-1/abc.txt',
        url: '/uploads/org-1/abc.txt',
        uploadedById: 'user-1',
        createdAt: new Date(),
      });

      await uploadFile(
        'org-1',
        'user-1',
        {
          buffer: Buffer.from('notes'),
          originalName: 'notes.txt',
          mimeType: 'text/plain',
          size: 100,
        },
        { pageId: 'page-1' }
      );

      const createCall = mockPrisma.file.create.mock.calls[0][0];
      expect(createCall.data.pageId).toBe('page-1');
    });
  });

  // ===========================================
  // GET FILE
  // ===========================================

  describe('getFile', () => {
    it('should return file metadata from DB', async () => {
      mockPrisma.file.findFirst.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        pageId: null,
        name: 'abc.pdf',
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        storageType: 'LOCAL',
        storagePath: 'org-1/abc.pdf',
        url: '/uploads/org-1/abc.pdf',
        uploadedById: 'user-1',
        createdAt: new Date(),
      });

      const result = await getFile('org-1', 'file-1');

      expect(result.id).toBe('file-1');
      expect(mockPrisma.file.findFirst).toHaveBeenCalledWith({
        where: { id: 'file-1', organizationId: 'org-1' },
        omit: { contentPath: true, replacedPath: true },
      });
    });

    it('should throw FILE_NOT_FOUND for wrong org', async () => {
      mockPrisma.file.findFirst.mockResolvedValue(null);

      await expect(getFile('wrong-org', 'file-1')).rejects.toThrow('FILE_NOT_FOUND');
    });
  });

  // ===========================================
  // DOWNLOAD FILE
  // ===========================================

  describe('downloadFile', () => {
    it('should return file buffer from storage provider', async () => {
      mockPrisma.file.findFirst.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        pageId: null,
        name: 'abc.pdf',
        originalName: 'document.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        storageType: 'LOCAL',
        storagePath: 'org-1/abc.pdf',
        url: '/uploads/org-1/abc.pdf',
        uploadedById: 'user-1',
        createdAt: new Date(),
      });

      const content = Buffer.from('pdf content');
      mockStorageProvider.download.mockResolvedValue(content);

      const result = await downloadFile('org-1', 'file-1');

      expect(result.buffer).toEqual(content);
      expect(result.mimeType).toBe('application/pdf');
      expect(result.filename).toBe('document.pdf');
    });
  });

  // ===========================================
  // LIST FILES
  // ===========================================

  describe('listFiles', () => {
    it('should return files for an org', async () => {
      mockPrisma.file.findMany.mockResolvedValue([
        {
          id: 'file-1',
          organizationId: 'org-1',
          pageId: null,
          name: 'abc.pdf',
          originalName: 'document.pdf',
          mimeType: 'application/pdf',
          size: 1024,
          storageType: 'LOCAL',
          storagePath: 'org-1/abc.pdf',
          url: '/uploads/org-1/abc.pdf',
          uploadedById: 'user-1',
          createdAt: new Date(),
        },
      ]);

      const result = await listFiles('org-1');

      expect(result).toHaveLength(1);
      expect(mockPrisma.file.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1' },
        orderBy: { createdAt: 'desc' },
        omit: { contentPath: true, replacedPath: true },
      });
    });

    it('should filter by pageId when provided', async () => {
      mockPrisma.file.findMany.mockResolvedValue([]);

      await listFiles('org-1', { pageId: 'page-1' });

      expect(mockPrisma.file.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', pageId: 'page-1' },
        orderBy: { createdAt: 'desc' },
        omit: { contentPath: true, replacedPath: true },
      });
    });
  });

  // ===========================================
  // DELETE FILE
  // ===========================================

  describe('deleteFile', () => {
    it('should remove from storage and delete DB record', async () => {
      const file = { id: 'file-1', organizationId: 'org-1', storagePath: 'org-1/abc.pdf' };
      mockPrisma.file.findFirst.mockResolvedValue(file);
      mockPrisma.file.delete.mockResolvedValue(file);
      mockPrisma.$transaction.mockImplementation(async (work) => work(mockPrisma));

      await deleteFile('org-1', 'file-1', 'user-1');

      expect(mockStorageProvider.delete).toHaveBeenCalledWith('org-1/abc.pdf');
      expect(mockPrisma.file.delete).toHaveBeenCalledWith({
        where: { id: 'file-1' },
      });
    });

    it('should throw FILE_NOT_FOUND if file does not exist', async () => {
      mockPrisma.file.findFirst.mockResolvedValue(null);

      await expect(deleteFile('org-1', 'nonexistent', 'user-1')).rejects.toThrow('FILE_NOT_FOUND');
    });
  });

  // ===========================================
  // GET STORAGE INFO
  // ===========================================

  describe('getStorageInfo', () => {
    it('should return storage type and usage stats', async () => {
      mockPrisma.file.count.mockResolvedValue(10);
      mockPrisma.file.aggregate.mockResolvedValue({
        _sum: { size: 102400 },
      });

      const result = await getStorageInfo();

      expect(result.type).toBe('LOCAL');
      expect(result.totalFiles).toBe(10);
      expect(result.totalSize).toBe(102400);
    });

    it('should return 0 for totalSize when no files exist', async () => {
      mockPrisma.file.count.mockResolvedValue(0);
      mockPrisma.file.aggregate.mockResolvedValue({
        _sum: { size: null },
      });

      const result = await getStorageInfo();

      expect(result.totalFiles).toBe(0);
      expect(result.totalSize).toBe(0);
    });
  });

  // ===========================================
  // TEST STORAGE CONNECTION
  // ===========================================

  describe('testStorageConnection', () => {
    it('should delegate to provider.testConnection()', async () => {
      mockStorageProvider.testConnection.mockResolvedValue({
        success: true,
        message: 'Connected',
      });

      const result = await testStorageConnection();

      expect(result.success).toBe(true);
      expect(mockStorageProvider.testConnection).toHaveBeenCalledTimes(1);
    });
  });
});
