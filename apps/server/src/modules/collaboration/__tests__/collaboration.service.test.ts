import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// Mock setup using vi.hoisted for proper hoisting
const { mockPrisma, mockPrismaPage, mockPrismaOrganizationMember } = vi.hoisted(() => {
  const mockPrismaPage = {
    findFirst: vi.fn(),
    updateMany: vi.fn(),
  };

  const mockPrismaOrganizationMember = {
    findUnique: vi.fn(),
  };

  const mockPrisma = {
    pagePermission: { findFirst: vi.fn() },
    page: mockPrismaPage,
    organizationMember: mockPrismaOrganizationMember,
  };

  return { mockPrisma, mockPrismaPage, mockPrismaOrganizationMember };
});

// Mock the prisma module
vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));

// Import service after mocking
import * as collaborationService from '../collaboration.service.js';

function resetMocks() {
  Object.values(mockPrismaPage).forEach((mock) => mock.mockReset());
  Object.values(mockPrismaOrganizationMember).forEach((mock) => mock.mockReset());
}

describe('Collaboration Service', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  const now = new Date();
  const yjsState = Buffer.from([1, 2, 3, 4]);

  const mockPage = {
    id: 'page-123',
    organizationId: 'org-123',
    title: 'Test Page',
    yjsState: yjsState,
    trashedAt: null,
    createdById: 'user-123',
    syncState: 'SYNCED',
    yjsLineage: 'lineage-1',
    organization: { contentFormat: 1, keyEpoch: 1 },
    createdAt: now,
    updatedAt: now,
  };

  const mockMembership = {
    id: 'member-123',
    organizationId: 'org-123',
    userId: 'user-123',
    role: 'MEMBER',
  };

  const target = {
    organizationId: 'org-123',
    pageId: 'page-123',
    lineage: 'lineage-1',
    format: 1 as const,
  };
  const syncedWhere = {
    id: 'page-123',
    organizationId: 'org-123',
    trashedAt: null,
    syncState: 'SYNCED',
    yjsLineage: 'lineage-1',
    organization: { contentFormat: 1 },
    yjsFormat: 1,
  };

  // ===========================================
  // LOAD DOCUMENT
  // ===========================================

  describe('loadDocument', () => {
    it('should load the state of a SYNCED page under its lineage only', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);

      const result = await collaborationService.loadDocument(target);

      expect(result).toEqual(yjsState);
      expect(mockPrismaPage.findFirst).toHaveBeenCalledWith({
        where: syncedWhere,
        select: { yjsState: true },
      });
    });

    it('should return null if page has no Yjs state', async () => {
      mockPrismaPage.findFirst.mockResolvedValue({ ...mockPage, yjsState: null });

      await expect(collaborationService.loadDocument(target)).resolves.toBeNull();
    });

    it('should throw when no SYNCED page matches', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(null);

      await expect(collaborationService.loadDocument(target)).rejects.toThrow('PAGE_NOT_SYNCED');
    });
  });

  // ===========================================
  // STORE DOCUMENT
  // ===========================================

  describe('storeDocument', () => {
    it('should store in one conditional write', async () => {
      mockPrismaPage.updateMany.mockResolvedValue({ count: 1 });

      await expect(collaborationService.storeDocument(target, yjsState, 'user-123')).resolves.toBe(
        true
      );

      expect(mockPrismaPage.updateMany).toHaveBeenCalledWith({
        where: {
          ...syncedWhere,
          // Also the last store of a document that was open when the upgrade started
          organization: {
            OR: [
              syncedWhere.organization,
              { contentUpgradeStartedAt: { not: null }, contentUpgradedAt: null },
            ],
          },
        },
        data: { yjsState, updatedById: 'user-123' },
      });
    });

    it('should report that nothing was stored when no SYNCED page matches', async () => {
      mockPrismaPage.updateMany.mockResolvedValue({ count: 0 });

      await expect(collaborationService.storeDocument(target, yjsState, 'user-123')).resolves.toBe(
        false
      );
    });
  });

  // ===========================================
  // VALIDATE PAGE ACCESS
  // ===========================================

  describe('validatePageAccess', () => {
    it('should return true if user has access to page', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaOrganizationMember.findUnique.mockResolvedValue(mockMembership);

      const result = await collaborationService.validatePageAccess('page-123', 'user-123');

      expect(result).toEqual({
        hasAccess: true,
        organizationId: 'org-123',
        pageId: 'page-123',
        readOnly: false,
        syncState: 'SYNCED',
        yjsLineage: 'lineage-1',
        contentFormat: 1,
        keyEpoch: 1,
        unconverted: false,
      });
    });

    it('should return false if page does not exist', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(null);

      const result = await collaborationService.validatePageAccess('nonexistent', 'user-123');

      expect(result).toEqual({
        hasAccess: false,
        organizationId: null,
        pageId: 'nonexistent',
        readOnly: true,
        syncState: null,
        yjsLineage: null,
        contentFormat: null,
        keyEpoch: null,
        unconverted: false,
      });
    });

    it('should return false if page is trashed', async () => {
      mockPrismaPage.findFirst.mockResolvedValue({
        ...mockPage,
        trashedAt: now,
      });

      const result = await collaborationService.validatePageAccess('page-123', 'user-123');

      expect(result).toEqual({
        hasAccess: false,
        organizationId: 'org-123',
        pageId: 'page-123',
        readOnly: true,
        syncState: null,
        yjsLineage: null,
        contentFormat: null,
        keyEpoch: null,
        unconverted: false,
      });
    });

    it('should return false if user is not org member', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);
      mockPrismaOrganizationMember.findUnique.mockResolvedValue(null);

      const result = await collaborationService.validatePageAccess('page-123', 'user-456');

      expect(result).toEqual({
        hasAccess: false,
        organizationId: 'org-123',
        pageId: 'page-123',
        readOnly: true,
        syncState: null,
        yjsLineage: null,
        contentFormat: null,
        keyEpoch: null,
        unconverted: false,
      });
    });
  });

  // ===========================================
  // GET PAGE INFO
  // ===========================================

  describe('getPageInfo', () => {
    it('should return page title and organization', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(mockPage);

      const result = await collaborationService.getPageInfo('page-123');

      expect(result).toEqual({
        id: 'page-123',
        title: 'Test Page',
        organizationId: 'org-123',
      });
    });

    it('should return null if page does not exist', async () => {
      mockPrismaPage.findFirst.mockResolvedValue(null);

      const result = await collaborationService.getPageInfo('nonexistent');

      expect(result).toBeNull();
    });
  });
});
