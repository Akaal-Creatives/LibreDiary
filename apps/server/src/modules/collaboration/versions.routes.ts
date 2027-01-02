import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import * as versionsService from './versions.service.js';
import { requireAuth } from '../auth/auth.middleware.js';
import { requireOrgAccess } from '../organizations/organizations.middleware.js';
import {
  getAuthUser,
  PageContentChangedError,
  PAGE_READ_ONLY_ERROR,
  sendValidationError,
} from '../../utils/errors.js';
import { KeyEpochError, sendKeyEpochError } from '../../utils/key-epoch.js';
import { CONTENT_FORMAT_ERROR } from '../../utils/content-format.js';
import { withCanEdit } from '../permissions/permissions.service.js';

// Request types
interface VersionParams {
  orgId: string;
  pageId: string;
  versionId?: string;
}

const restoreSchema = z.object({
  // Required; the service asks for it after the permission check
  expectedRevision: z.number().int().min(0).optional(),
  htmlContent: z.string().optional(),
  // The number of the workspace key that sealed htmlContent
  keyEpoch: z.number().int().min(1).optional(),
});

const errorMessages: Record<string, string> = {
  VERSION_NOT_FOUND: 'Version not found',
  [PAGE_READ_ONLY_ERROR.code]: PAGE_READ_ONLY_ERROR.message,
  [CONTENT_FORMAT_ERROR.code]: CONTENT_FORMAT_ERROR.message,
  REVISION_REQUIRED:
    'Nothing was restored. Send the contentRevision of the page as expectedRevision.',
  RESTORE_IN_BROWSER:
    'Nothing was restored. This version has no text the server can use: send htmlContent.',
  RESTORE_BODY_NOT_ALLOWED: 'Nothing was restored. This version has its own text.',
  CONTENT_FORM_MISMATCH: 'Nothing was restored. The text does not have the form of the workspace.',
  VERSION_UNREADABLE: 'The text of this version cannot be read',
  CANVAS_RESTORE_NOT_SUPPORTED: 'A version of a canvas cannot be restored',
  PAGE_FLUSH_FAILED: 'Nothing was saved. The open page could not be stored. Try again.',
};

// Error code to HTTP status mapping
const errorStatusMap: Record<string, number> = {
  PAGE_NOT_FOUND: 404,
  VERSION_NOT_FOUND: 404,
  PAGE_IN_TRASH: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  PAGE_READ_ONLY: PAGE_READ_ONLY_ERROR.status,
  CONTENT_FORMAT_NOT_SUPPORTED: CONTENT_FORMAT_ERROR.status,
  PAGE_FLUSH_FAILED: 503,
  REVISION_REQUIRED: 428,
  RESTORE_IN_BROWSER: 409,
  RESTORE_BODY_NOT_ALLOWED: 400,
  CONTENT_FORM_MISMATCH: 400,
  VERSION_UNREADABLE: 422,
  CANVAS_RESTORE_NOT_SUPPORTED: 422,
  VERSION_HAS_SAVED_TEXT: 409,
  VERSION_STATE_NOT_FOUND: 404,
  VERSION_STATE_UNREADABLE: 422,
};

function getErrorStatus(error: Error): number {
  return errorStatusMap[error.message] || 500;
}

function sendError(error: Error, reply: FastifyReply) {
  if (error instanceof KeyEpochError) return sendKeyEpochError(reply, error);
  if (error instanceof PageContentChangedError) {
    return reply.status(409).send({
      success: false,
      error: {
        code: 'CONTENT_CHANGED',
        message: 'Nothing was restored. The page changed since you read it.',
        details: { contentRevision: error.contentRevision },
      },
    });
  }
  // The code is the one of a version with no text the server can use; the details tell
  // the two apart. Here the page is open for live editing: sending htmlContent would not help
  if (error.message === 'RESTORE_SYNCED') {
    return reply.status(409).send({
      success: false,
      error: {
        code: 'RESTORE_IN_BROWSER',
        message:
          'Nothing was restored. The page is open for live editing. Restore the version in the browser.',
        details: { syncState: 'SYNCED' },
      },
    });
  }
  const code = error.message;
  const message = errorMessages[code] ?? code;
  return reply.status(getErrorStatus(error)).send({ success: false, error: { code, message } });
}

/** Answer with what `work` returns, or with the error it throws. */
async function answer(reply: FastifyReply, work: () => Promise<unknown>, status = 200) {
  try {
    return reply.status(status).send({ success: true, data: await work() });
  } catch (error) {
    return sendError(error as Error, reply);
  }
}

export default async function versionsRoutes(fastify: FastifyInstance) {
  // Add authentication and org access hooks
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);

  /**
   * GET /api/v1/organizations/:orgId/pages/:pageId/versions
   * Get all versions for a page
   */
  fastify.get(
    '/',
    async (request: FastifyRequest<{ Params: VersionParams }>, reply: FastifyReply) => {
      const { orgId, pageId } = request.params;
      return answer(reply, () => versionsService.getVersions(orgId, pageId));
    }
  );

  /**
   * GET /api/v1/organizations/:orgId/pages/:pageId/versions/:versionId
   * Get a specific version
   */
  fastify.get(
    '/:versionId',
    async (request: FastifyRequest<{ Params: VersionParams }>, reply: FastifyReply) => {
      const { orgId, pageId, versionId } = request.params;
      return answer(reply, async () => {
        const version = await versionsService.getVersion(orgId, pageId, versionId!);
        if (!version) throw new Error('VERSION_NOT_FOUND');
        return version;
      });
    }
  );

  /**
   * GET /api/v1/organizations/:orgId/pages/:pageId/versions/:versionId/yjs-state
   * The state of a version with no saved text, for the browser to read
   */
  fastify.get(
    '/:versionId/yjs-state',
    async (request: FastifyRequest<{ Params: VersionParams }>, reply: FastifyReply) => {
      const { orgId, pageId, versionId } = request.params;
      const userId = getAuthUser(request).id;
      return answer(reply, async () => {
        const data = await versionsService.getVersionState(orgId, pageId, versionId!, userId);
        // Page content, with the encryption at rest removed where the server has the key
        reply.header('Cache-Control', 'no-store');
        return data;
      });
    }
  );

  /**
   * POST /api/v1/organizations/:orgId/pages/:pageId/versions
   * Create a new version snapshot
   */
  fastify.post(
    '/',
    async (request: FastifyRequest<{ Params: VersionParams }>, reply: FastifyReply) => {
      const { orgId, pageId } = request.params;
      const userId = getAuthUser(request).id;
      return answer(reply, () => versionsService.createVersion(orgId, pageId, userId), 201);
    }
  );

  /**
   * GET /api/v1/organizations/:orgId/pages/:pageId/versions/:versionId/diff
   * Compare two versions and return a structured diff
   */
  fastify.get(
    '/:versionId/diff',
    async (
      request: FastifyRequest<{ Params: VersionParams; Querystring: { compareWith?: string } }>,
      reply: FastifyReply
    ) => {
      const { orgId, pageId, versionId } = request.params;
      const { compareWith } = request.query;

      if (!compareWith) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'MISSING_COMPARE_WITH',
            message: 'Query parameter "compareWith" is required (version ID or "current")',
          },
        });
      }

      return answer(reply, () =>
        versionsService.diffVersions(orgId, pageId, versionId!, compareWith)
      );
    }
  );

  /**
   * POST /api/v1/organizations/:orgId/pages/:pageId/versions/:versionId/restore
   * Restore a page to a specific version
   */
  fastify.post(
    '/:versionId/restore',
    async (request: FastifyRequest<{ Params: VersionParams }>, reply: FastifyReply) => {
      const { orgId, pageId, versionId } = request.params;
      const userId = getAuthUser(request).id;
      const body = restoreSchema.safeParse(request.body ?? {});
      if (!body.success) return sendValidationError(reply, body.error);

      return answer(reply, async () => {
        const page = await versionsService.restoreVersion(
          orgId,
          pageId,
          versionId!,
          userId,
          body.data
        );
        return withCanEdit(page, userId);
      });
    }
  );
}
