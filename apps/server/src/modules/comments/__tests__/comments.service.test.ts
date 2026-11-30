import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// Mock setup using vi.hoisted for proper hoisting
const {
  mockPrisma,
  resetMocks,
  mockComment,
  mockCommentWithPage,
  mockPage,
  _mockUser,
  mockCreateCommentReplyNotification,
  mockCreateCommentResolvedNotification,
} = vi.hoisted(() => {
  const mockPrismaComment = {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  };

  const mockPrismaFile = {
    findFirst: vi.fn(),
  };

  const mockPrismaPage = {
    findFirst: vi.fn(),
  };

  const mockPrismaUser = {
    findUnique: vi.fn(),
  };

  const mockPrisma = {
    comment: mockPrismaComment,
    page: mockPrismaPage,
    user: mockPrismaUser,
    file: mockPrismaFile,
  };

  const mockCreateCommentReplyNotification = vi.fn().mockResolvedValue({});
  const mockCreateCommentResolvedNotification = vi.fn().mockResolvedValue({});

  function resetMocks() {
    Object.values(mockPrismaComment).forEach((mock) => mock.mockReset());
    Object.values(mockPrismaPage).forEach((mock) => mock.mockReset());
    Object.values(mockPrismaUser).forEach((mock) => mock.mockReset());
    Object.values(mockPrismaFile).forEach((mock) => mock.mockReset());
    mockCreateCommentReplyNotification.mockReset().mockResolvedValue({});
    mockCreateCommentResolvedNotification.mockReset().mockResolvedValue({});
  }

  const now = new Date();

  const mockUser = {
    id: 'user-123',
    name: 'Test User',
    email: 'test@example.com',
    avatarUrl: null,
  };

  const mockPage = {
    id: 'page-123',
    organizationId: 'org-123',
    title: 'Test Page',
    trashedAt: null,
  };

  const mockComment = {
    id: 'comment-123',
    pageId: 'page-123',
    parentId: null,
    blockId: null,
    content: 'Test comment content',
    isResolved: false,
    resolvedAt: null,
    resolvedById: null,
    createdById: 'user-123',
    createdAt: now,
    updatedAt: now,
    createdBy: mockUser,
    resolvedBy: null,
  };

  // Comment with page relation for resolveComment
  const mockCommentWithPage = {
    ...mockComment,
    page: {
      id: 'page-123',
      title: 'Test Page',
    },
  };

  return {
    mockPrisma,
    resetMocks,
    mockComment,
    mockCommentWithPage,
    mockPage,
    _mockUser: mockUser,
    mockCreateCommentReplyNotification,
    mockCreateCommentResolvedNotification,
  };
});

// Mock the prisma module BEFORE importing comments.service
vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));

// Mock the notification service
vi.mock('../../notifications/notifications.service.js', () => ({
  createCommentReplyNotification: mockCreateCommentReplyNotification,
  createCommentResolvedNotification: mockCreateCommentResolvedNotification,
}));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));

// Import service AFTER mocking
import * as commentsService from '../comments.service.js';

describe('Comments Service', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  describe('createComment', () => {
    it('should create a comment on a page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.create.mockResolvedValue(mockComment);

      const result = await commentsService.createComment(
        'org-123',
        'page-123',
        'user-123',
        'Test comment content'
      );

      expect(result.id).toBe('comment-123');
      expect(result.content).toBe('Test comment content');
      expect(mockPrisma.comment.create).toHaveBeenCalledWith({
        data: {
          pageId: 'page-123',
          content: 'Test comment content',
          createdById: 'user-123',
          parentId: undefined,
          blockId: undefined,
          fileId: undefined,
          pdfPage: undefined,
        },
        include: expect.objectContaining({
          createdBy: expect.any(Object),
        }),
      });
    });

    it('should create a reply to an existing comment', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue({
        id: 'comment-123',
        createdById: 'user-123',
      });
      mockPrisma.comment.create.mockResolvedValue({
        ...mockComment,
        id: 'comment-456',
        parentId: 'comment-123',
      });

      const result = await commentsService.createComment(
        'org-123',
        'page-123',
        'user-123',
        'Reply content',
        { parentId: 'comment-123' }
      );

      expect(result.parentId).toBe('comment-123');
    });

    it('should send notification when replying to another users comment', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue({
        id: 'comment-123',
        createdById: 'other-user-456', // Different user
      });
      mockPrisma.comment.create.mockResolvedValue({
        ...mockComment,
        id: 'comment-456',
        parentId: 'comment-123',
        createdBy: { id: 'user-123', name: 'Reply Author' },
      });

      await commentsService.createComment('org-123', 'page-123', 'user-123', 'Reply content', {
        parentId: 'comment-123',
      });

      expect(mockCreateCommentReplyNotification).toHaveBeenCalledWith({
        recipientId: 'other-user-456',
        actorId: 'user-123',
        actorName: 'Reply Author',
        pageId: 'page-123',
        pageTitle: 'Test Page',
        commentId: 'comment-456',
      });
    });

    it('should not send notification when replying to own comment', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue({
        id: 'comment-123',
        createdById: 'user-123', // Same user
      });
      mockPrisma.comment.create.mockResolvedValue({
        ...mockComment,
        id: 'comment-456',
        parentId: 'comment-123',
      });

      await commentsService.createComment('org-123', 'page-123', 'user-123', 'Reply content', {
        parentId: 'comment-123',
      });

      expect(mockCreateCommentReplyNotification).not.toHaveBeenCalled();
    });

    it('should create an inline comment with blockId', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.create.mockResolvedValue({
        ...mockComment,
        blockId: 'block-abc',
      });

      const result = await commentsService.createComment(
        'org-123',
        'page-123',
        'user-123',
        'Inline comment',
        { blockId: 'block-abc' }
      );

      expect(result.blockId).toBe('block-abc');
    });

    it('should throw PAGE_NOT_FOUND for non-existent page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      await expect(
        commentsService.createComment('org-123', 'nonexistent', 'user-123', 'Comment')
      ).rejects.toThrow('PAGE_NOT_FOUND');
    });

    it('should throw PAGE_IN_TRASH for trashed page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue({
        ...mockPage,
        trashedAt: new Date(),
      });

      await expect(
        commentsService.createComment('org-123', 'page-123', 'user-123', 'Comment')
      ).rejects.toThrow('PAGE_IN_TRASH');
    });

    it('should throw PARENT_COMMENT_NOT_FOUND for non-existent parent', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue(null);

      await expect(
        commentsService.createComment('org-123', 'page-123', 'user-123', 'Reply', {
          parentId: 'nonexistent',
        })
      ).rejects.toThrow('PARENT_COMMENT_NOT_FOUND');
    });
  });

  describe('getComments', () => {
    it('should return all comments for a page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findMany.mockResolvedValue([mockComment]);

      const result = await commentsService.getComments('org-123', 'page-123');

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('comment-123');
    });

    it('should return comments with nested replies', async () => {
      const reply = {
        ...mockComment,
        id: 'comment-456',
        parentId: 'comment-123',
        content: 'Reply content',
      };
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findMany.mockResolvedValue([{ ...mockComment, replies: [reply] }]);

      const result = await commentsService.getComments('org-123', 'page-123');

      expect(result[0].replies).toHaveLength(1);
      expect(result[0].replies[0].id).toBe('comment-456');
    });

    it('should filter comments by blockId', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findMany.mockResolvedValue([{ ...mockComment, blockId: 'block-abc' }]);

      await commentsService.getComments('org-123', 'page-123', { blockId: 'block-abc' });

      expect(mockPrisma.comment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            blockId: 'block-abc',
          }),
        })
      );
    });

    it('should throw PAGE_NOT_FOUND for non-existent page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      await expect(commentsService.getComments('org-123', 'nonexistent')).rejects.toThrow(
        'PAGE_NOT_FOUND'
      );
    });
  });

  describe('PDF page comments', () => {
    const pdf = { fileId: 'file-pdf', pdfPage: 3 };

    it('creates a top-level comment on a PDF page of a file in the org', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.file.findFirst.mockResolvedValue({ id: 'file-pdf' });
      mockPrisma.comment.create.mockResolvedValue({ ...mockComment, ...pdf });

      await commentsService.createComment('org-123', 'page-123', 'user-123', 'On page 3', {
        pdf,
      });

      expect(mockPrisma.file.findFirst).toHaveBeenCalledWith({
        where: { id: 'file-pdf', organizationId: 'org-123', mimeType: 'application/pdf' },
        select: { id: true },
      });
      expect(mockPrisma.comment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ fileId: 'file-pdf', pdfPage: 3 }),
        })
      );
    });

    it('refuses a PDF that is not a file of the organisation', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.file.findFirst.mockResolvedValue(null);

      await expect(
        commentsService.createComment('org-123', 'page-123', 'user-123', 'x', { pdf })
      ).rejects.toThrow('FILE_NOT_FOUND');
      expect(mockPrisma.comment.create).not.toHaveBeenCalled();
    });

    it.each([0, -1, 1.5, Number.NaN])('refuses page number %s', async (pdfPage) => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      await expect(
        commentsService.createComment('org-123', 'page-123', 'user-123', 'x', {
          pdf: { fileId: 'file-pdf', pdfPage },
        })
      ).rejects.toThrow('pdfPage must be an integer');
      expect(mockPrisma.comment.create).not.toHaveBeenCalled();
    });

    it("puts a reply on its parent's PDF page", async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue({
        id: 'comment-123',
        createdById: 'user-123',
        ...pdf,
      });
      mockPrisma.comment.create.mockResolvedValue({ ...mockComment, parentId: 'comment-123' });

      await commentsService.createComment('org-123', 'page-123', 'user-123', 'Reply', {
        parentId: 'comment-123',
      });

      expect(mockPrisma.comment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            parentId: 'comment-123',
            fileId: 'file-pdf',
            pdfPage: 3,
          }),
        })
      );
    });

    it('refuses a reply that names another PDF page than its parent', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue({
        id: 'comment-123',
        createdById: 'user-123',
        ...pdf,
      });

      await expect(
        commentsService.createComment('org-123', 'page-123', 'user-123', 'Reply', {
          parentId: 'comment-123',
          pdf: { fileId: 'file-pdf', pdfPage: 4 },
        })
      ).rejects.toThrow('PDF_TARGET_MISMATCH');
    });

    it('keeps a reply to a normal comment off every PDF page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findFirst.mockResolvedValue({
        id: 'comment-123',
        createdById: 'user-123',
        fileId: null,
        pdfPage: null,
      });
      mockPrisma.comment.create.mockResolvedValue(mockComment);

      await commentsService.createComment('org-123', 'page-123', 'user-123', 'Reply', {
        parentId: 'comment-123',
      });

      expect(mockPrisma.comment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ fileId: undefined, pdfPage: undefined }),
        })
      );
    });

    it('filters comments by PDF page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findMany.mockResolvedValue([]);

      await commentsService.getComments('org-123', 'page-123', pdf);

      expect(mockPrisma.comment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { pageId: 'page-123', parentId: null, fileId: 'file-pdf', pdfPage: 3 },
        })
      );
    });

    it('filters comments by PDF file for every page', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      mockPrisma.comment.findMany.mockResolvedValue([]);

      await commentsService.getComments('org-123', 'page-123', { fileId: 'file-pdf' });

      expect(mockPrisma.comment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { pageId: 'page-123', parentId: null, fileId: 'file-pdf' },
        })
      );
    });

    it('refuses a page filter with no file', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(mockPage);
      await expect(
        commentsService.getComments('org-123', 'page-123', { pdfPage: 2 })
      ).rejects.toThrow('PDF_PAGE_NEEDS_FILE');
    });

    it('counts comments per PDF page, in page order', async () => {
      mockPrisma.page.findFirst.mockResolvedValue({ id: 'page-123' });
      mockPrisma.comment.groupBy.mockResolvedValue([
        { pdfPage: 7, _count: { _all: 1 } },
        { pdfPage: 2, _count: { _all: 4 } },
      ]);

      const counts = await commentsService.getPdfCommentCounts('org-123', 'page-123', 'file-pdf');

      expect(counts).toEqual([
        { pdfPage: 2, count: 4 },
        { pdfPage: 7, count: 1 },
      ]);
      expect(mockPrisma.page.findFirst).toHaveBeenCalledWith({
        where: { id: 'page-123', organizationId: 'org-123' },
        select: { id: true },
      });
      expect(mockPrisma.comment.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { pageId: 'page-123', fileId: 'file-pdf', pdfPage: { not: null } },
        })
      );
    });

    it('refuses counts for a page of another organisation', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);
      await expect(
        commentsService.getPdfCommentCounts('org-123', 'page-x', 'file-pdf')
      ).rejects.toThrow('PAGE_NOT_FOUND');
      expect(mockPrisma.comment.groupBy).not.toHaveBeenCalled();
    });
  });

  describe('updateComment', () => {
    it('should update comment content', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(mockComment);
      mockPrisma.comment.update.mockResolvedValue({
        ...mockComment,
        content: 'Updated content',
      });

      const result = await commentsService.updateComment(
        'comment-123',
        'user-123',
        'Updated content'
      );

      expect(result.content).toBe('Updated content');
      expect(mockPrisma.comment.update).toHaveBeenCalledWith({
        where: { id: 'comment-123' },
        data: { content: 'Updated content' },
        include: expect.any(Object),
      });
    });

    it('should throw COMMENT_NOT_FOUND for non-existent comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(null);

      await expect(
        commentsService.updateComment('nonexistent', 'user-123', 'Updated')
      ).rejects.toThrow('COMMENT_NOT_FOUND');
    });

    it('should throw NOT_COMMENT_AUTHOR if user is not the author', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue({
        ...mockComment,
        createdById: 'other-user',
      });

      await expect(
        commentsService.updateComment('comment-123', 'user-123', 'Updated')
      ).rejects.toThrow('NOT_COMMENT_AUTHOR');
    });
  });

  describe('deleteComment', () => {
    it('should delete a comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(mockComment);
      mockPrisma.comment.delete.mockResolvedValue(mockComment);

      await commentsService.deleteComment('comment-123', 'user-123');

      expect(mockPrisma.comment.delete).toHaveBeenCalledWith({
        where: { id: 'comment-123' },
      });
    });

    it('should throw COMMENT_NOT_FOUND for non-existent comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(null);

      await expect(commentsService.deleteComment('nonexistent', 'user-123')).rejects.toThrow(
        'COMMENT_NOT_FOUND'
      );
    });

    it('should throw NOT_COMMENT_AUTHOR if user is not the author', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue({
        ...mockComment,
        createdById: 'other-user',
      });

      await expect(commentsService.deleteComment('comment-123', 'user-123')).rejects.toThrow(
        'NOT_COMMENT_AUTHOR'
      );
    });
  });

  describe('resolveComment', () => {
    it('should resolve a comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(mockCommentWithPage);
      mockPrisma.comment.update.mockResolvedValue({
        ...mockComment,
        isResolved: true,
        resolvedAt: new Date(),
        resolvedById: 'user-123',
      });

      const result = await commentsService.resolveComment('comment-123', 'user-123', true);

      expect(result.isResolved).toBe(true);
      expect(result.resolvedById).toBe('user-123');
    });

    it('should send notification when resolving another users comment', async () => {
      const commentByOtherUser = {
        ...mockCommentWithPage,
        createdById: 'other-user-456',
      };
      mockPrisma.comment.findFirst.mockResolvedValue(commentByOtherUser);
      mockPrisma.comment.update.mockResolvedValue({
        ...mockComment,
        isResolved: true,
        resolvedAt: new Date(),
        resolvedById: 'user-123',
      });
      mockPrisma.user.findUnique.mockResolvedValue({ name: 'Resolver User' });

      await commentsService.resolveComment('comment-123', 'user-123', true);

      expect(mockCreateCommentResolvedNotification).toHaveBeenCalledWith({
        recipientId: 'other-user-456',
        actorId: 'user-123',
        actorName: 'Resolver User',
        pageId: 'page-123',
        pageTitle: 'Test Page',
        commentId: 'comment-123',
      });
    });

    it('should not send notification when resolving own comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(mockCommentWithPage);
      mockPrisma.comment.update.mockResolvedValue({
        ...mockComment,
        isResolved: true,
        resolvedAt: new Date(),
        resolvedById: 'user-123',
      });

      await commentsService.resolveComment('comment-123', 'user-123', true);

      expect(mockCreateCommentResolvedNotification).not.toHaveBeenCalled();
    });

    it('should unresolve a comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue({
        ...mockCommentWithPage,
        isResolved: true,
        resolvedAt: new Date(),
        resolvedById: 'user-123',
      });
      mockPrisma.comment.update.mockResolvedValue({
        ...mockComment,
        isResolved: false,
        resolvedAt: null,
        resolvedById: null,
      });

      const result = await commentsService.resolveComment('comment-123', 'user-123', false);

      expect(result.isResolved).toBe(false);
      expect(result.resolvedById).toBeNull();
    });

    it('should throw COMMENT_NOT_FOUND for non-existent comment', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue(null);

      await expect(commentsService.resolveComment('nonexistent', 'user-123', true)).rejects.toThrow(
        'COMMENT_NOT_FOUND'
      );
    });

    it('should throw CANNOT_RESOLVE_REPLY for reply comments', async () => {
      mockPrisma.comment.findFirst.mockResolvedValue({
        ...mockCommentWithPage,
        parentId: 'parent-comment',
      });

      await expect(commentsService.resolveComment('comment-123', 'user-123', true)).rejects.toThrow(
        'CANNOT_RESOLVE_REPLY'
      );
    });
  });

  describe('getCommentCount', () => {
    beforeEach(() => {
      mockPrisma.page.findFirst.mockResolvedValue({ id: 'page-123' });
    });

    it('should return count of comments for a page', async () => {
      mockPrisma.comment.count.mockResolvedValue(5);

      const result = await commentsService.getCommentCount('org-123', 'page-123');

      expect(result).toBe(5);
      expect(mockPrisma.page.findFirst).toHaveBeenCalledWith({
        where: { id: 'page-123', organizationId: 'org-123' },
        select: { id: true },
      });
      expect(mockPrisma.comment.count).toHaveBeenCalledWith({
        where: { pageId: 'page-123' },
      });
    });

    it('refuses the count for a page of another organisation', async () => {
      mockPrisma.page.findFirst.mockResolvedValue(null);

      await expect(commentsService.getCommentCount('org-123', 'page-x')).rejects.toThrow(
        'PAGE_NOT_FOUND'
      );
      expect(mockPrisma.comment.count).not.toHaveBeenCalled();
    });

    it('should return count of unresolved comments', async () => {
      mockPrisma.comment.count.mockResolvedValue(3);

      const result = await commentsService.getCommentCount('org-123', 'page-123', {
        unresolvedOnly: true,
      });

      expect(result).toBe(3);
      expect(mockPrisma.comment.count).toHaveBeenCalledWith({
        where: {
          pageId: 'page-123',
          isResolved: false,
          parentId: null,
        },
      });
    });
  });
});
