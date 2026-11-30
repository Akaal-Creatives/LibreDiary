import type { FastifyInstance } from 'fastify';
import * as commentsService from './comments.service.js';
import { requireAuth } from '../auth/auth.middleware.js';
import { requireOrgAccess } from '../organizations/organizations.middleware.js';
import { getAuthUser, mapServiceError, type ErrorMap } from '../../utils/errors.js';

// ===========================================
// TYPE DEFINITIONS
// ===========================================

interface PageParams {
  pageId: string;
}

interface CommentParams extends PageParams {
  commentId: string;
}

interface GetCommentsQuery {
  blockId?: string;
  fileId?: string;
  pdfPage?: number;
}

interface PdfCountsQuery {
  fileId: string;
}

interface GetCountQuery {
  unresolvedOnly?: string;
}

interface CreateCommentBody {
  content: string;
  parentId?: string;
  blockId?: string;
  fileId?: string;
  pdfPage?: number;
}

interface UpdateCommentBody {
  content: string;
}

interface ResolveCommentBody {
  resolve: boolean;
}

/** Highest page number a comment can name; PDF files have far fewer pages. */
const PDF_PAGE_MAX = 100_000;

// ===========================================
// ERROR MAP
// ===========================================

const errorMap: ErrorMap = {
  PAGE_NOT_FOUND: {
    status: 404,
    code: 'PAGE_NOT_FOUND',
    message: 'Page not found',
  },
  PAGE_IN_TRASH: {
    status: 400,
    code: 'PAGE_IN_TRASH',
    message: 'Cannot add comments to a trashed page',
  },
  COMMENT_NOT_FOUND: {
    status: 404,
    code: 'COMMENT_NOT_FOUND',
    message: 'Comment not found',
  },
  PARENT_COMMENT_NOT_FOUND: {
    status: 404,
    code: 'PARENT_COMMENT_NOT_FOUND',
    message: 'Parent comment not found',
  },
  NOT_COMMENT_AUTHOR: {
    status: 403,
    code: 'NOT_COMMENT_AUTHOR',
    message: 'You can only modify your own comments',
  },
  FILE_NOT_FOUND: {
    status: 404,
    code: 'FILE_NOT_FOUND',
    message: 'PDF file not found',
  },
  PDF_TARGET_MISMATCH: {
    status: 400,
    code: 'PDF_TARGET_MISMATCH',
    message: 'A reply must be on the same PDF page as its parent',
  },
  PDF_PAGE_NEEDS_FILE: {
    status: 400,
    code: 'PDF_PAGE_NEEDS_FILE',
    message: 'pdfPage needs fileId',
  },
  CANNOT_RESOLVE_REPLY: {
    status: 400,
    code: 'CANNOT_RESOLVE_REPLY',
    message: 'Only top-level comments can be resolved',
  },
};

// ===========================================
// COMMENTS ROUTES
// ===========================================

export default async function commentsRoutes(fastify: FastifyInstance): Promise<void> {
  // Add authentication and org access hooks
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);
  /**
   * GET /pages/:pageId/comments
   * Get all comments for a page
   */
  fastify.get<{ Params: PageParams; Querystring: GetCommentsQuery }>(
    '/',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            blockId: { type: 'string' },
            fileId: { type: 'string', minLength: 1, maxLength: 100 },
            pdfPage: { type: 'integer', minimum: 1, maximum: PDF_PAGE_MAX },
          },
          dependencies: { pdfPage: ['fileId'] },
        },
      },
    },
    async (request, reply) => {
      const { pageId } = request.params;
      const { blockId, fileId, pdfPage } = request.query;
      const organizationId = request.organizationId;

      try {
        const comments = await commentsService.getComments(organizationId!, pageId, {
          blockId,
          fileId,
          pdfPage,
        });

        return {
          success: true,
          data: { comments },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * GET /pages/:pageId/comments/count
   * Get comment count for a page
   */
  fastify.get<{ Params: PageParams; Querystring: GetCountQuery }>(
    '/count',
    async (request, reply) => {
      const { pageId } = request.params;
      const unresolvedOnly = request.query.unresolvedOnly === 'true';

      try {
        const count = await commentsService.getCommentCount(request.organizationId!, pageId, {
          unresolvedOnly,
        });

        return {
          success: true,
          data: { count },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * GET /pages/:pageId/comments/pdf-counts?fileId=
   * Comment counts for each page of one PDF file
   */
  fastify.get<{ Params: PageParams; Querystring: PdfCountsQuery }>(
    '/pdf-counts',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['fileId'],
          properties: { fileId: { type: 'string', minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const { pageId } = request.params;
      try {
        const counts = await commentsService.getPdfCommentCounts(
          request.organizationId!,
          pageId,
          request.query.fileId
        );
        return { success: true, data: { counts } };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * POST /pages/:pageId/comments
   * Create a new comment
   */
  fastify.post<{ Params: PageParams; Body: CreateCommentBody }>(
    '/',
    {
      schema: {
        body: {
          type: 'object',
          required: ['content'],
          properties: {
            content: { type: 'string', minLength: 1 },
            parentId: { type: 'string' },
            blockId: { type: 'string' },
            fileId: { type: 'string', minLength: 1, maxLength: 100 },
            pdfPage: { type: 'integer', minimum: 1, maximum: PDF_PAGE_MAX },
          },
          // A PDF page comment names both the file and the page
          dependencies: { fileId: ['pdfPage'], pdfPage: ['fileId'] },
        },
      },
    },
    async (request, reply) => {
      const { pageId } = request.params;
      const { content, parentId, blockId, fileId, pdfPage } = request.body;
      const pdf = fileId !== undefined && pdfPage !== undefined ? { fileId, pdfPage } : undefined;
      const userId = getAuthUser(request).id;
      const organizationId = request.organizationId;

      try {
        const comment = await commentsService.createComment(
          organizationId!,
          pageId,
          userId,
          content,
          { parentId, blockId, pdf }
        );

        return reply.status(201).send({
          success: true,
          data: { comment },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * PATCH /pages/:pageId/comments/:commentId
   * Update a comment
   */
  fastify.patch<{ Params: CommentParams; Body: UpdateCommentBody }>(
    '/:commentId',
    {
      schema: {
        body: {
          type: 'object',
          required: ['content'],
          properties: {
            content: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const { commentId } = request.params;
      const { content } = request.body;
      const userId = getAuthUser(request).id;

      try {
        const comment = await commentsService.updateComment(commentId, userId, content);

        return {
          success: true,
          data: { comment },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * DELETE /pages/:pageId/comments/:commentId
   * Delete a comment
   */
  fastify.delete<{ Params: CommentParams }>('/:commentId', async (request, reply) => {
    const { commentId } = request.params;
    const userId = getAuthUser(request).id;

    try {
      await commentsService.deleteComment(commentId, userId);

      return {
        success: true,
        data: { deleted: true },
      };
    } catch (error) {
      return mapServiceError(error, reply, errorMap);
    }
  });

  /**
   * POST /pages/:pageId/comments/:commentId/resolve
   * Resolve or unresolve a comment
   */
  fastify.post<{ Params: CommentParams; Body: ResolveCommentBody }>(
    '/:commentId/resolve',
    {
      schema: {
        body: {
          type: 'object',
          required: ['resolve'],
          properties: {
            resolve: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const { commentId } = request.params;
      const { resolve } = request.body;
      const userId = getAuthUser(request).id;

      try {
        const comment = await commentsService.resolveComment(commentId, userId, resolve);

        return {
          success: true,
          data: { comment },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}
