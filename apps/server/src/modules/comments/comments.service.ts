import { prisma } from '../../lib/prisma.js';
import {
  createCommentReplyNotification,
  createCommentResolvedNotification,
} from '../notifications/notifications.service.js';
import { triggerWebhooks } from '../webhooks/webhook-delivery.service.js';
import { logAudit } from '../audit/audit.service.js';
import { logger } from '../../lib/logger.js';

/** A page of a PDF file shown in a PDF block. Pages count from 1. */
interface PdfCommentTarget {
  fileId: string;
  pdfPage: number;
}

interface CreateCommentOptions {
  parentId?: string;
  blockId?: string;
  /** Top-level comments only; a reply always takes its parent's target. */
  pdf?: PdfCommentTarget;
}

export interface CommentFilter {
  blockId?: string;
  /** All comments on one PDF file, or with pdfPage, on one page of it. */
  fileId?: string;
  pdfPage?: number;
}

interface GetCommentCountOptions {
  unresolvedOnly?: boolean;
}

const commentInclude = {
  createdBy: {
    select: {
      id: true,
      name: true,
      email: true,
      avatarUrl: true,
    },
  },
  resolvedBy: {
    select: {
      id: true,
      name: true,
    },
  },
};

function assertPdfPage(pdfPage: number): void {
  if (!Number.isInteger(pdfPage) || pdfPage < 1) {
    throw new Error(`pdfPage must be an integer from 1, got ${pdfPage}`);
  }
}

/** The PDF must be a file of the same organisation. */
async function assertPdfFile(organizationId: string, fileId: string): Promise<void> {
  const file = await prisma.file.findFirst({
    where: { id: fileId, organizationId, mimeType: 'application/pdf' },
    select: { id: true },
  });
  if (!file) throw new Error('FILE_NOT_FOUND');
}

const commentWithRepliesInclude = {
  ...commentInclude,
  replies: {
    include: commentInclude,
    orderBy: { createdAt: 'asc' as const },
  },
};

/**
 * A reply sits on the same PDF page as its parent. A client that names a
 * different target is wrong, so refuse it instead of moving the reply.
 */
function replyPdfTarget(
  parent: { fileId: string | null; pdfPage: number | null },
  requested: PdfCommentTarget | undefined
): PdfCommentTarget | null {
  const inherited =
    parent.fileId !== null && parent.pdfPage !== null
      ? { fileId: parent.fileId, pdfPage: parent.pdfPage }
      : null;
  if (
    requested &&
    (requested.fileId !== inherited?.fileId || requested.pdfPage !== inherited?.pdfPage)
  ) {
    throw new Error('PDF_TARGET_MISMATCH');
  }
  return inherited;
}

/**
 * Create a new comment on a page
 */
export async function createComment(
  organizationId: string,
  pageId: string,
  userId: string,
  content: string,
  options: CreateCommentOptions = {}
) {
  // Verify page exists and belongs to organization
  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  // If parentId is provided, verify parent comment exists and get author for notification
  let parentCommentAuthorId: string | null = null;
  let pdf: PdfCommentTarget | null = options.pdf ?? null;
  if (options.parentId) {
    const parentComment = await prisma.comment.findFirst({
      where: {
        id: options.parentId,
        pageId,
      },
      select: {
        id: true,
        createdById: true,
        fileId: true,
        pdfPage: true,
      },
    });

    if (!parentComment) {
      throw new Error('PARENT_COMMENT_NOT_FOUND');
    }
    parentCommentAuthorId = parentComment.createdById;
    pdf = replyPdfTarget(parentComment, options.pdf);
  } else if (pdf) {
    assertPdfPage(pdf.pdfPage);
    await assertPdfFile(organizationId, pdf.fileId);
  }

  const comment = await prisma.comment.create({
    data: {
      pageId,
      content,
      createdById: userId,
      parentId: options.parentId,
      blockId: options.blockId,
      fileId: pdf?.fileId,
      pdfPage: pdf?.pdfPage,
    },
    include: commentInclude,
  });

  // Send notification for reply (if this is a reply and not replying to self)
  if (options.parentId && parentCommentAuthorId && parentCommentAuthorId !== userId) {
    try {
      const actorName = comment.createdBy?.name || 'Someone';
      await createCommentReplyNotification({
        recipientId: parentCommentAuthorId,
        actorId: userId,
        actorName,
        pageId,
        pageTitle: page.title,
        commentId: comment.id,
      });
    } catch (error) {
      // Log but don't fail comment creation if notification fails
      logger.error(error, 'failed to create comment reply notification');
    }
  }

  triggerWebhooks(organizationId, 'comment.created', { commentId: comment.id, pageId }).catch(
    () => {}
  );

  logAudit({
    action: 'COMMENT_CREATED',
    userId,
    organizationId,
    resourceType: 'comment',
    resourceId: comment.id,
    metadata: { pageId },
  });

  return comment;
}

/**
 * Get all comments for a page
 */
export async function getComments(
  organizationId: string,
  pageId: string,
  filter: CommentFilter = {}
) {
  // Verify page exists and belongs to organization
  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  if (filter.pdfPage !== undefined) {
    assertPdfPage(filter.pdfPage);
    if (!filter.fileId) throw new Error('PDF_PAGE_NEEDS_FILE');
  }

  const whereClause: {
    pageId: string;
    parentId: null;
    blockId?: string;
    fileId?: string;
    pdfPage?: number;
  } = {
    pageId,
    parentId: null, // Only get top-level comments, replies are included via relation
  };

  if (filter.blockId) {
    whereClause.blockId = filter.blockId;
  }
  if (filter.fileId) {
    whereClause.fileId = filter.fileId;
  }
  if (filter.pdfPage !== undefined) {
    whereClause.pdfPage = filter.pdfPage;
  }

  const comments = await prisma.comment.findMany({
    where: whereClause,
    include: commentWithRepliesInclude,
    orderBy: { createdAt: 'desc' },
  });

  return comments;
}

/**
 * Update a comment's content
 */
export async function updateComment(commentId: string, userId: string, content: string) {
  const comment = await prisma.comment.findFirst({
    where: { id: commentId },
  });

  if (!comment) {
    throw new Error('COMMENT_NOT_FOUND');
  }

  if (comment.createdById !== userId) {
    throw new Error('NOT_COMMENT_AUTHOR');
  }

  const updatedComment = await prisma.comment.update({
    where: { id: commentId },
    data: { content },
    include: commentInclude,
  });

  logAudit({
    action: 'COMMENT_UPDATED',
    userId,
    resourceType: 'comment',
    resourceId: commentId,
  });

  return updatedComment;
}

/**
 * Delete a comment
 */
export async function deleteComment(commentId: string, userId: string) {
  const comment = await prisma.comment.findFirst({
    where: { id: commentId },
  });

  if (!comment) {
    throw new Error('COMMENT_NOT_FOUND');
  }

  if (comment.createdById !== userId) {
    throw new Error('NOT_COMMENT_AUTHOR');
  }

  await prisma.comment.delete({
    where: { id: commentId },
  });

  logAudit({
    action: 'COMMENT_DELETED',
    userId,
    resourceType: 'comment',
    resourceId: commentId,
  });
}

/**
 * Resolve or unresolve a comment
 */
export async function resolveComment(commentId: string, userId: string, resolve: boolean) {
  const comment = await prisma.comment.findFirst({
    where: { id: commentId },
    include: {
      page: {
        select: {
          id: true,
          title: true,
          organizationId: true,
        },
      },
    },
  });

  if (!comment) {
    throw new Error('COMMENT_NOT_FOUND');
  }

  // Only top-level comments can be resolved
  if (comment.parentId) {
    throw new Error('CANNOT_RESOLVE_REPLY');
  }

  const updatedComment = await prisma.comment.update({
    where: { id: commentId },
    data: {
      isResolved: resolve,
      resolvedAt: resolve ? new Date() : null,
      resolvedById: resolve ? userId : null,
    },
    include: commentInclude,
  });

  // Send notification when resolving (not unresolving) and not resolving own comment
  if (resolve && comment.createdById !== userId) {
    try {
      const resolver = await prisma.user.findUnique({
        where: { id: userId },
        select: { name: true },
      });
      const actorName = resolver?.name || 'Someone';

      await createCommentResolvedNotification({
        recipientId: comment.createdById,
        actorId: userId,
        actorName,
        pageId: comment.page.id,
        pageTitle: comment.page.title,
        commentId,
      });
    } catch (error) {
      // Log but don't fail resolution if notification fails
      logger.error(error, 'failed to create comment resolved notification');
    }
  }

  if (resolve) {
    triggerWebhooks(comment.page.organizationId, 'comment.resolved', {
      commentId,
      pageId: comment.page.id,
    }).catch((err) => logger.error(err, 'webhook delivery failed'));
  }

  logAudit({
    action: resolve ? 'COMMENT_RESOLVED' : 'COMMENT_UNRESOLVED',
    userId,
    organizationId: comment.page.organizationId,
    resourceType: 'comment',
    resourceId: commentId,
    metadata: { pageId: comment.page.id },
  });

  return updatedComment;
}

/**
 * Get count of comments for a page. The page must belong to the organisation.
 */
export async function getCommentCount(
  organizationId: string,
  pageId: string,
  options: GetCommentCountOptions = {}
) {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId },
    select: { id: true },
  });
  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  const whereClause: {
    pageId: string;
    isResolved?: boolean;
    parentId?: null;
  } = { pageId };

  if (options.unresolvedOnly) {
    whereClause.isResolved = false;
    whereClause.parentId = null; // Only count top-level unresolved
  }

  const count = await prisma.comment.count({
    where: whereClause,
  });

  return count;
}

/**
 * Comment counts (top-level comments and replies) for each page of one PDF
 * file on a page. Pages with no comments are left out.
 */
export async function getPdfCommentCounts(
  organizationId: string,
  pageId: string,
  fileId: string
): Promise<Array<{ pdfPage: number; count: number }>> {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId },
    select: { id: true },
  });
  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  const groups = await prisma.comment.groupBy({
    by: ['pdfPage'],
    where: { pageId, fileId, pdfPage: { not: null } },
    _count: { _all: true },
  });

  return groups
    .filter((g): g is typeof g & { pdfPage: number } => g.pdfPage !== null)
    .map((g) => ({ pdfPage: g.pdfPage, count: g._count._all }))
    .sort((a, b) => a.pdfPage - b.pdfPage);
}
