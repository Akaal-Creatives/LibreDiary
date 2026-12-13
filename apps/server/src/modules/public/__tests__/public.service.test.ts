import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// Mock setup using vi.hoisted for proper hoisting
const { mockPrisma, resetMocks, mockPage, _now } = vi.hoisted(() => {
  const mockPrismaPage = {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  };

  const mockPrismaPagePermission = {
    findFirst: vi.fn(),
    update: vi.fn(),
  };

  const mockPrismaOrganization = {
    findUnique: vi.fn(),
  };

  const mockPrisma = {
    page: mockPrismaPage,
    pagePermission: mockPrismaPagePermission,
    organization: mockPrismaOrganization,
  };

  function resetMocks() {
    Object.values(mockPrismaPage).forEach((mock) => mock.mockReset());
    Object.values(mockPrismaPagePermission).forEach((mock) => mock.mockReset());
    Object.values(mockPrismaOrganization).forEach((mock) => mock.mockReset());
    mockPrismaPagePermission.update.mockResolvedValue({});
    // Default: unencrypted
    mockPrismaOrganization.findUnique.mockResolvedValue({ isEncrypted: false });
  }

  const now = new Date();

  const mockPage = {
    id: 'page-123',
    organizationId: 'org-123',
    title: 'Test Page',
    htmlContent: '<p>Test content</p>',
    isPublic: true,
    publicSlug: 'test-page-abc123',
    trashedAt: null,
    createdById: 'user-123',
    createdAt: now,
    updatedAt: now,
    createdBy: {
      id: 'user-123',
      name: 'Test Author',
      email: 'author@example.com',
    },
  };

  return { mockPrisma, resetMocks, mockPage, _now: now };
});

// Mock the prisma module BEFORE importing public.service
vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));

// Import service AFTER mocking
import * as publicService from '../public.service.js';
import { verifyUploadSig } from '../../../lib/upload-signing.js';

const FILE = '0b1c2d3e-aaaa-bbbb-cccc-1234567890ab.png';
const SIGNED = /\?exp=(\d+)&amp;sig=([A-Za-z0-9_-]+)/;

/** The query that was added to the one upload URL in the HTML, checked against the key */
function expectSigned(html: string | null, key: string) {
  const match = SIGNED.exec(html ?? '');
  expect(match, html ?? '').not.toBeNull();
  expect(verifyUploadSig(key, match![1], match![2])).toBe(true);
}

describe('Public Service', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  describe('getPublicPage', () => {
    it('should return public page by slug', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);

      const result = await publicService.getPublicPage('test-page-abc123');

      expect(result.title).toBe('Test Page');
      expect(result.isPublic).toBe(true);
      expect(mockPrisma.page.findFirst).toHaveBeenCalledWith({
        where: {
          publicSlug: 'test-page-abc123',
          trashedAt: null,
        },
        select: expect.objectContaining({
          id: true,
          title: true,
          htmlContent: true,
          isPublic: true,
          publicSlug: true,
        }),
      });
    });

    it('should throw PAGE_NOT_FOUND for non-existent slug', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      await expect(publicService.getPublicPage('nonexistent')).rejects.toThrow('PAGE_NOT_FOUND');
    });

    it('should throw PAGE_NOT_PUBLIC for private page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue({
        ...mockPage,
        isPublic: false,
      });

      await expect(publicService.getPublicPage('private-page')).rejects.toThrow('PAGE_NOT_PUBLIC');
    });
  });

  describe('a page of an encrypted workspace (LD-20.1)', () => {
    beforeEach(() => {
      mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true });
    });

    it('is not served by its public slug, even when it was made public before', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);

      await expect(publicService.getPublicPage('test-page-abc123')).rejects.toThrow(
        'PAGE_NOT_FOUND'
      );
      expect(mockPrisma.organization.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'org-123' } })
      );
    });

    it('is not served by a share link, and the access is not recorded', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        level: 'VIEW',
        expiresAt: null,
        page: { ...mockPage, icon: null },
      });

      await expect(publicService.getPageByShareToken('token')).rejects.toThrow('PAGE_NOT_FOUND');
      expect(mockPrisma.pagePermission.update).not.toHaveBeenCalled();
    });
  });

  describe('togglePublicAccess', () => {
    it('should enable public access and generate slug', async () => {
      mockPrisma.page.findUnique.mockResolvedValue({
        ...mockPage,
        isPublic: false,
        publicSlug: null,
      });
      mockPrisma.page.findFirst.mockResolvedValue(null); // No existing slug
      mockPrisma.page.update.mockResolvedValue({
        ...mockPage,
        isPublic: true,
        publicSlug: 'test-page-abc123',
      });

      const result = await publicService.togglePublicAccess('page-123', true);

      expect(result.isPublic).toBe(true);
      expect(result.publicSlug).toBeTruthy();
      expect(mockPrisma.page.update).toHaveBeenCalledWith({
        where: { id: 'page-123' },
        data: {
          isPublic: true,
          publicSlug: expect.any(String),
        },
      });
    });

    it('should disable public access and keep slug', async () => {
      mockPrisma.page.findUnique.mockResolvedValue(mockPage);
      mockPrisma.page.update.mockResolvedValue({
        ...mockPage,
        isPublic: false,
      });

      const result = await publicService.togglePublicAccess('page-123', false);

      expect(result.isPublic).toBe(false);
      // Slug is preserved for re-enabling
      expect(mockPrisma.page.update).toHaveBeenCalledWith({
        where: { id: 'page-123' },
        data: {
          isPublic: false,
        },
      });
    });

    it('should throw PAGE_NOT_FOUND for non-existent page', async () => {
      mockPrisma.page.findUnique.mockResolvedValue(null);

      await expect(publicService.togglePublicAccess('nonexistent', true)).rejects.toThrow(
        'PAGE_NOT_FOUND'
      );
    });

    it('should reject enabling public access when org is encrypted', async () => {
      mockPrisma.page.findUnique.mockResolvedValue({
        ...mockPage,
        isPublic: false,
        publicSlug: null,
        organizationId: 'org-123',
      });
      mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true });

      await expect(publicService.togglePublicAccess('page-123', true)).rejects.toThrow(
        'PUBLIC_SHARING_DISABLED_ENCRYPTED'
      );
    });

    it('should allow disabling public access when org is encrypted', async () => {
      mockPrisma.page.findUnique.mockResolvedValue({
        ...mockPage,
        isPublic: true,
        organizationId: 'org-123',
      });
      mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true });
      mockPrisma.page.update.mockResolvedValue({
        ...mockPage,
        isPublic: false,
      });

      const result = await publicService.togglePublicAccess('page-123', false);
      expect(result.isPublic).toBe(false);
    });
  });

  describe('generatePublicSlug', () => {
    it('should generate a unique slug from title', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null); // No collision

      const slug = await publicService.generatePublicSlug('My Test Page');

      expect(slug).toMatch(/^my-test-page-[a-z0-9]+$/);
    });

    it('should handle special characters in title', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      const slug = await publicService.generatePublicSlug('Hello! @World# 2024');

      expect(slug).toMatch(/^hello-world-2024-[a-z0-9]+$/);
    });

    it('should regenerate slug on collision', async () => {
      // First call returns collision, second call returns null
      mockPrisma.page.findFirst
        .mockResolvedValueOnce({ id: 'existing' })
        .mockResolvedValueOnce(null);

      const slug = await publicService.generatePublicSlug('Test Page');

      expect(slug).toMatch(/^test-page-[a-z0-9]+$/);
      expect(mockPrisma.page.findFirst).toHaveBeenCalledTimes(2);
    });
  });

  describe('getPageByShareToken', () => {
    const mockSharedPage = {
      id: 'page-456',
      organizationId: 'org-123',
      title: 'Shared Test Page',
      htmlContent: '<p>Shared content</p>',
      icon: '📝',
      trashedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      createdBy: {
        id: 'user-123',
        name: 'Test Author',
      },
    };

    it('should return page for valid share token', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'valid-token',
        level: 'VIEW',
        expiresAt: null,
        page: mockSharedPage,
      });

      const result = await publicService.getPageByShareToken('valid-token');

      expect(result.id).toBe('page-456');
      expect(result.title).toBe('Shared Test Page');
      expect(result.permission.level).toBe('VIEW');
    });

    it('should return page with EDIT permission', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'edit-token',
        level: 'EDIT',
        expiresAt: null,
        page: mockSharedPage,
      });

      const result = await publicService.getPageByShareToken('edit-token');

      expect(result.permission.level).toBe('EDIT');
    });

    it('should throw INVALID_SHARE_TOKEN for non-existent token', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue(null);

      await expect(publicService.getPageByShareToken('invalid')).rejects.toThrow(
        'INVALID_SHARE_TOKEN'
      );
    });

    it('should throw SHARE_TOKEN_EXPIRED for expired token', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'expired-token',
        level: 'VIEW',
        expiresAt: new Date(Date.now() - 1000000), // Past date
        page: mockSharedPage,
      });

      await expect(publicService.getPageByShareToken('expired-token')).rejects.toThrow(
        'SHARE_TOKEN_EXPIRED'
      );
    });

    it('should throw PAGE_NOT_FOUND for trashed page', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'valid-token',
        level: 'VIEW',
        expiresAt: null,
        page: { ...mockSharedPage, trashedAt: new Date() },
      });

      await expect(publicService.getPageByShareToken('valid-token')).rejects.toThrow(
        'PAGE_NOT_FOUND'
      );
    });

    it('should throw PAGE_NOT_FOUND if page is null', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'valid-token',
        level: 'VIEW',
        expiresAt: null,
        page: null,
      });

      await expect(publicService.getPageByShareToken('valid-token')).rejects.toThrow(
        'PAGE_NOT_FOUND'
      );
    });

    it('should update lastAccessedAt on valid access', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'valid-token',
        level: 'VIEW',
        expiresAt: null,
        page: mockSharedPage,
      });

      await publicService.getPageByShareToken('valid-token');

      expect(mockPrisma.pagePermission.update).toHaveBeenCalledWith({
        where: { id: 'perm-123' },
        data: { lastAccessedAt: expect.any(Date) },
      });
    });

    it('should not update lastAccessedAt for expired tokens', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'expired-token',
        level: 'VIEW',
        expiresAt: new Date(Date.now() - 1000000),
        page: mockSharedPage,
      });

      await expect(publicService.getPageByShareToken('expired-token')).rejects.toThrow(
        'SHARE_TOKEN_EXPIRED'
      );

      expect(mockPrisma.pagePermission.update).not.toHaveBeenCalled();
    });

    it('should not throw if lastAccessedAt update fails', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'valid-token',
        level: 'VIEW',
        expiresAt: null,
        page: mockSharedPage,
      });
      mockPrisma.pagePermission.update.mockRejectedValue(new Error('DB error'));

      const result = await publicService.getPageByShareToken('valid-token');

      expect(result.id).toBe('page-456');
    });
  });

  describe('signed upload URLs in public HTML', () => {
    async function publicHtml(htmlContent: string) {
      mockPrisma.page.findFirst.mockResolvedValue({ ...mockPage, htmlContent });
      return publicService.getPublicPage('test-page-abc123');
    }

    it('asks for the organisation of the page, but does not return it', async () => {
      const page = await publicHtml('<p>x</p>');

      expect(mockPrisma.page.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ organizationId: true }) })
      );
      expect(page).not.toHaveProperty('organizationId');
    });

    it('signs a relative upload URL of the own organisation', async () => {
      const page = await publicHtml(`<p><img src="/uploads/org-123/${FILE}"></p>`);

      expect(page.htmlContent).toContain(`src="/uploads/org-123/${FILE}?exp=`);
      expectSigned(page.htmlContent, `org-123/${FILE}`);
    });

    it('signs an absolute upload URL and a link, in single or double quotes', async () => {
      const page = await publicHtml(
        `<img src='https://api.example.com/uploads/org-123/${FILE}'><a href="/uploads/org-123/doc.pdf">d</a>`
      );

      expect(page.htmlContent).toMatch(
        new RegExp(
          `src='https://api\\.example\\.com/uploads/org-123/${FILE}\\?exp=\\d+&amp;sig=[\\w-]+'`
        )
      );
      expect(page.htmlContent).toMatch(
        /href="\/uploads\/org-123\/doc\.pdf\?exp=\d+&amp;sig=[\w-]+"/
      );
    });

    it.each([
      ['another organisation', `<img src="/uploads/org-999/${FILE}">`],
      ['a path that is not a plain file name', '<img src="/uploads/org-123/../org-999/x.png">'],
      ['a URL that already has a query', `<img src="/uploads/org-123/${FILE}?v=1">`],
      ['a nested path', `<img src="/uploads/org-123/sub/${FILE}">`],
      ['text that is not an attribute', `<p>/uploads/org-123/${FILE}</p>`],
      ['an organisation id used as a prefix', `<img src="/uploads/org-1234/${FILE}">`],
    ])('leaves %s untouched', async (_name, html) => {
      const page = await publicHtml(html);

      expect(page.htmlContent).toBe(html);
    });

    it('keeps a null body', async () => {
      const page = await publicHtml(null as unknown as string);

      expect(page.htmlContent).toBeNull();
    });

    it('signs the upload URLs of a page opened with a share link', async () => {
      mockPrisma.pagePermission.findFirst.mockResolvedValue({
        id: 'perm-123',
        shareToken: 'valid-token',
        level: 'VIEW',
        expiresAt: null,
        page: {
          id: 'page-456',
          organizationId: 'org-123',
          title: 'Shared',
          htmlContent: `<img src="/uploads/org-123/${FILE}"><img src="/uploads/org-9/${FILE}">`,
          icon: null,
          trashedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          createdBy: null,
        },
      });

      const page = await publicService.getPageByShareToken('valid-token');

      expectSigned(page.htmlContent, `org-123/${FILE}`);
      expect(page.htmlContent).toContain(`<img src="/uploads/org-9/${FILE}">`);
      expect(page).not.toHaveProperty('organizationId');
      expect(mockPrisma.pagePermission.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          include: {
            page: { select: expect.objectContaining({ organizationId: true }) },
          },
        })
      );
    });
  });
});
