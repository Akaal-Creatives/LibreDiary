import * as Y from 'yjs';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// Mock setup using vi.hoisted for proper hoisting (avoids importing real Prisma)
const { mockPrisma, mockPrismaPage, mockPrismaOrganization, resetMocks, mockPage, now } =
  vi.hoisted(() => {
    const mockPrismaPage = {
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
      delete: vi.fn(),
      aggregate: vi.fn(),
    };

    const mockPrismaFavorite = {
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      aggregate: vi.fn(),
    };

    const mockPrismaOrganization = {
      findUnique: vi.fn(),
    };

    const mockPrisma = {
      page: mockPrismaPage,
      favorite: mockPrismaFavorite,
      organization: mockPrismaOrganization,
      pagePermission: { findFirst: vi.fn(async () => null) },
      organizationMember: { findUnique: vi.fn(async () => ({ role: 'MEMBER' })) },
      $transaction: vi.fn((work: (tx: unknown) => unknown): unknown => work(mockPrisma)),
      $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
      $queryRawUnsafe: vi.fn(),
    };

    function resetMocks() {
      Object.values(mockPrismaPage).forEach((mock) => mock.mockReset());
      Object.values(mockPrismaFavorite).forEach((mock) => mock.mockReset());
      Object.values(mockPrismaOrganization).forEach((mock) => mock.mockReset());
      mockPrisma.$transaction.mockReset();
      mockPrisma.$queryRawUnsafe.mockReset();
      // Default: unencrypted workspace
      mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: false });
    }

    const now = new Date();

    const mockPage = {
      id: 'page-123',
      organizationId: 'org-123',
      parentId: null,
      position: 0,
      title: 'Test Page',
      icon: null,
      coverUrl: null,
      yjsState: null,
      htmlContent: null,
      isPublic: false,
      publicSlug: null,
      trashedAt: null,
      createdById: 'user-123',
      updatedById: null,
      createdAt: now,
      updatedAt: now,
    };

    return { mockPrisma, mockPrismaPage, mockPrismaOrganization, resetMocks, mockPage, now };
  });

// Mock the prisma module BEFORE importing pages.service
vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));

// Import service AFTER mocking
import * as pagesService from '../pages.service.js';

/** A minimal envelope: version byte 1, then IV and ciphertext */
const ENVELOPE = Buffer.from([1, ...new Array(40).fill(7)]).toString('base64');

describe('Pages Service - Write Operations', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  describe('updatePage', () => {
    it('should update page title', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaPage.update.mockResolvedValue({
        ...mockPage,
        title: 'Updated Title',
      });

      const result = await pagesService.updatePage('org-123', 'page-123', 'user-123', {
        title: 'Updated Title',
      });

      expect(result.title).toBe('Updated Title');
    });

    it('should update page htmlContent', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaPage.updateManyAndReturn.mockResolvedValue([
        { ...mockPage, htmlContent: '<p>Hello World</p>' },
      ]);

      const result = await pagesService.updatePage('org-123', 'page-123', 'user-123', {
        htmlContent: '<p>Hello World</p>',
        expectedRevision: 3,
      });

      expect(result.htmlContent).toBe('<p>Hello World</p>');
      // One conditional statement: the revision is part of the write
      expect(mockPrismaPage.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          id: 'page-123',
          organizationId: 'org-123',
          contentRevision: 3,
          syncState: { not: 'SYNCED' },
        },
        data: expect.objectContaining({
          htmlContent: '<p>Hello World</p>',
          updatedById: 'user-123',
          contentRevision: { increment: 1 },
        }),
      });
      expect(mockPrismaPage.update).not.toHaveBeenCalled();
    });

    it('should refuse a body save made from an older revision', async () => {
      mockPrismaPage.findFirst.mockResolvedValue({ ...mockPage, contentRevision: 5 });
      mockPrismaPage.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        pagesService.updatePage('org-123', 'page-123', 'user-123', {
          htmlContent: '<p>Stale</p>',
          expectedRevision: 3,
        })
      ).rejects.toMatchObject({ message: 'CONTENT_CHANGED', contentRevision: 5 });
    });

    describe('conversion of a state into saved text', () => {
      const unconverted = { ...mockPage, htmlContent: null, yjsState: new Uint8Array([1, 2, 3]) };
      const convert = {
        htmlContent: '<p>From state</p>',
        expectedRevision: 0,
        fromYjs: true as const,
      };

      it('stores the text and the mark only while the page has no saved text', async () => {
        mockPrismaPage.findFirst.mockResolvedValue(unconverted);
        mockPrismaPage.updateManyAndReturn.mockResolvedValue([mockPage]);

        await pagesService.updatePage('org-123', 'page-123', 'user-123', convert);

        const { where, data } = mockPrismaPage.updateManyAndReturn.mock.calls[0]![0];
        expect(where).toEqual({
          id: 'page-123',
          organizationId: 'org-123',
          contentRevision: 0,
          syncState: { not: 'SYNCED' },
          htmlContent: null,
          yjsState: { not: null },
        });
        expect(data).toMatchObject({ htmlContent: '<p>From state</p>', htmlFromYjs: true });
        expect(data).not.toHaveProperty('yjsState');
      });

      it('is refused when the page has saved text by then', async () => {
        mockPrismaPage.findFirst.mockResolvedValue({ ...unconverted, contentRevision: 1 });
        mockPrismaPage.updateManyAndReturn.mockResolvedValue([]);

        await expect(
          pagesService.updatePage('org-123', 'page-123', 'user-123', convert)
        ).rejects.toMatchObject({ message: 'CONTENT_CHANGED', contentRevision: 1 });
      });

      it('is refused with no revision', async () => {
        // No state: nothing but the missing revision can refuse the save
        mockPrismaPage.findFirst.mockResolvedValue({ ...unconverted, yjsState: null });

        await expect(
          pagesService.updatePage('org-123', 'page-123', 'user-123', {
            htmlContent: '<p>From state</p>',
            fromYjs: true,
          })
        ).rejects.toThrow('REVISION_REQUIRED');
        expect(mockPrismaPage.updateManyAndReturn).not.toHaveBeenCalled();
      });

      it('is not marked on any other save', async () => {
        mockPrismaPage.findFirst.mockResolvedValue(unconverted);
        mockPrismaPage.updateManyAndReturn.mockResolvedValue([mockPage]);

        await pagesService.updatePage('org-123', 'page-123', 'user-123', {
          htmlContent: '<p>Typed</p>',
          expectedRevision: 0,
        });

        const { data } = mockPrismaPage.updateManyAndReturn.mock.calls[0]![0];
        expect(data).not.toHaveProperty('htmlFromYjs');
      });
    });

    // The text of such a page is in its state: an empty htmlContent says nothing about it
    it.each(['', '<p></p>', '<p><br></p>', null])(
      'refuses a save with no revision over the body %j beside a state with text',
      async (htmlContent) => {
        const doc = new Y.Doc();
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText('Only here')]);
        doc.getXmlFragment('default').insert(0, [paragraph]);
        mockPrismaPage.findFirst.mockResolvedValue({
          ...mockPage,
          htmlContent,
          yjsState: Y.encodeStateAsUpdate(doc),
        });

        await expect(
          pagesService.updatePage('org-123', 'page-123', 'user-123', { htmlContent: '<p>x</p>' })
        ).rejects.toThrow('REVISION_REQUIRED');
        expect(mockPrismaPage.updateManyAndReturn).not.toHaveBeenCalled();
      }
    );

    it('should let a save with no revision replace an empty body only', async () => {
      mockPrismaPage.findFirst.mockResolvedValue({ ...mockPage, htmlContent: 'text' });
      mockPrismaPage.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        pagesService.updatePage('org-123', 'page-123', 'user-123', { htmlContent: 'new' })
      ).rejects.toThrow('REVISION_REQUIRED');
      expect(mockPrismaPage.updateManyAndReturn.mock.calls[0]![0].where.OR).toEqual([
        { htmlContent: null },
        { htmlContent: { in: ['', '<p></p>', '<p><br></p>'] } },
      ]);
    });

    it('should throw if page not found', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(null);

      await expect(
        pagesService.updatePage('org-123', 'nonexistent', 'user-123', {
          title: 'Updated',
        })
      ).rejects.toThrow('PAGE_NOT_FOUND');
    });

    it('should throw if page is trashed', async () => {
      mockPrismaPage.findFirst.mockResolvedValue({
        ...mockPage,
        trashedAt: now,
      });

      await expect(
        pagesService.updatePage('org-123', 'page-123', 'user-123', {
          title: 'Updated',
        })
      ).rejects.toThrow('PAGE_IN_TRASH');
    });

    it('should throw if public slug already exists', async () => {
      mockPrismaPage.findFirst
        .mockResolvedValueOnce(mockPage)
        .mockResolvedValueOnce({ id: 'other-page' });

      await expect(
        pagesService.updatePage('org-123', 'page-123', 'user-123', {
          publicSlug: 'taken-slug',
        })
      ).rejects.toThrow('SLUG_ALREADY_EXISTS');
    });

    it('should skip plainContent computation for encrypted workspaces', async () => {
      mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaPage.updateManyAndReturn.mockResolvedValue([
        {
          ...mockPage,
          htmlContent: ENVELOPE,
        },
      ]);

      await pagesService.updatePage('org-123', 'page-123', 'user-123', {
        htmlContent: ENVELOPE,
      });

      // plainContent should NOT be set when workspace is encrypted
      expect(mockPrismaPage.updateManyAndReturn).toHaveBeenCalledWith({
        where: expect.anything(),
        data: expect.not.objectContaining({
          plainContent: expect.any(String),
        }),
      });
    });

    it('should compute plainContent for unencrypted workspaces', async () => {
      mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: false });
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaPage.updateManyAndReturn.mockResolvedValue([
        {
          ...mockPage,
          htmlContent: '<p>Hello World</p>',
          plainContent: 'Hello World',
        },
      ]);

      await pagesService.updatePage('org-123', 'page-123', 'user-123', {
        htmlContent: '<p>Hello World</p>',
      });

      expect(mockPrismaPage.updateManyAndReturn).toHaveBeenCalledWith({
        where: expect.anything(),
        data: expect.objectContaining({
          plainContent: expect.any(String),
        }),
      });
    });

    it('should reject making page public when org is encrypted', async () => {
      mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);

      await expect(
        pagesService.updatePage('org-123', 'page-123', 'user-123', {
          isPublic: true,
        })
      ).rejects.toThrow('PUBLIC_SHARING_DISABLED_ENCRYPTED');
    });

    it('should allow making page private even when org is encrypted', async () => {
      mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });
      const publicPage = { ...mockPage, isPublic: true, publicSlug: 'test-slug' };
      mockPrismaPage.findFirst.mockResolvedValue(publicPage);
      mockPrismaPage.update.mockResolvedValue({ ...publicPage, isPublic: false });

      const result = await pagesService.updatePage('org-123', 'page-123', 'user-123', {
        isPublic: false,
      });

      expect(result.isPublic).toBe(false);
    });

    it('should allow non-public updates when org is encrypted', async () => {
      mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaPage.update.mockResolvedValue({ ...mockPage, title: 'New Title' });

      const result = await pagesService.updatePage('org-123', 'page-123', 'user-123', {
        title: 'New Title',
      });

      expect(result.title).toBe('New Title');
    });
  });

  describe('trashPage', () => {
    it('should trash a page', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      // CTE returns no descendants
      mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
      mockPrismaPage.updateMany.mockResolvedValue({ count: 1 });

      await pagesService.trashPage('org-123', 'page-123', 'user-123');

      expect(mockPrismaPage.updateMany).toHaveBeenCalled();
    });

    it('should trash page with descendants', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      // CTE returns descendant IDs
      mockPrisma.$queryRawUnsafe.mockResolvedValue([{ id: 'child-1' }]);
      mockPrismaPage.updateMany.mockResolvedValue({ count: 2 });

      await pagesService.trashPage('org-123', 'page-123', 'user-123');

      expect(mockPrismaPage.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['page-123', 'child-1'] },
          organizationId: 'org-123',
        },
        data: {
          trashedAt: expect.any(Date),
        },
      });
    });

    it('should throw if page already trashed', async () => {
      mockPrismaPage.findFirst.mockResolvedValue({
        ...mockPage,
        trashedAt: now,
      });

      await expect(pagesService.trashPage('org-123', 'page-123', 'user-123')).rejects.toThrow(
        'PAGE_ALREADY_IN_TRASH'
      );
    });
  });
});
