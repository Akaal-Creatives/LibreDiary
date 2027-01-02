import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import crypto from 'crypto';
import * as pagesService from './pages.service.js';
import * as adoption from './adoption.service.js';
import * as deviceCopies from './device-copy.service.js';
import * as incomingCopies from './incoming-copy.service.js';
import * as savedCopies from './saved-copy.service.js';
import { env } from '../../config/index.js';
import { INVALID_IDEMPOTENCY_KEY_BODY, readIdempotencyKey } from '../../utils/idempotency.js';
import type { Page } from '../../generated/prisma/client.js';
import { requireOrgAccess } from '../organizations/organizations.middleware.js';
import { requireAuth } from '../auth/auth.middleware.js';
import { allowApiTokens } from '../auth/api-token-access.js';
import {
  getAuthUser,
  mapServiceError,
  sendValidationError,
  PageContentChangedError,
  PAGE_READ_ONLY_ERROR,
  type ErrorMap,
} from '../../utils/errors.js';
import { CONTENT_FORMAT_ERROR } from '../../utils/content-format.js';
import { withCanEdit } from '../permissions/permissions.service.js';

// ===========================================
// REQUEST SCHEMAS
// ===========================================

const createPageSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  parentId: z.string().nullish(),
  icon: z.string().max(50).nullish(),
  type: z.enum(['document', 'canvas']).optional(),
});

const updatePageFields = z.object({
  title: z.string().min(1).max(255).optional(),
  icon: z.string().max(50).nullish(),
  coverUrl: z.string().nullish(),
  isPublic: z.boolean().optional(),
  publicSlug: z
    .string()
    .min(3)
    .max(100)
    .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens')
    .nullish(),
  htmlContent: z.string().nullish(),
  // Required with htmlContent, unless the stored body is empty
  expectedRevision: z.number().int().min(0).optional(),
  // The number of the workspace key that sealed htmlContent
  keyEpoch: z.number().int().min(1).optional(),
  // htmlContent was made from the Yjs state of a page that has no saved text
  fromYjs: z.literal(true).optional(),
  // The copy that the editor of a SYNCED page derives from the shared document
  derived: z.literal(true).optional(),
  yjsLineage: z.string().min(1).optional(),
  // Quick capture says so: its text is added to a page that is open for live editing
  source: z.literal('quick-capture').optional(),
});

const BODY_ONLY_FIELDS = [
  'title',
  'icon',
  'coverUrl',
  'isPublic',
  'publicSlug',
  'fromYjs',
  'source',
] as const;

const updatePageSchema = updatePageFields
  .refine((body) => !body.fromYjs || typeof body.htmlContent === 'string', {
    path: ['htmlContent'],
    message: 'Required with fromYjs',
  })
  .refine((body) => !body.derived || typeof body.htmlContent === 'string', {
    path: ['htmlContent'],
    message: 'Required with derived',
  })
  .refine((body) => !body.derived || typeof body.yjsLineage === 'string', {
    path: ['yjsLineage'],
    message: 'Required with derived',
  })
  .refine((body) => !body.derived || BODY_ONLY_FIELDS.every((field) => body[field] === undefined), {
    path: ['derived'],
    message: 'A derived save holds the body only',
  });

const adoptionSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    outcome: z.enum(['BOTH_EMPTY', 'ONLY_HTML', 'ONLY_YJS', 'EQUAL', 'CHOICE']),
    stateDigest: z.string().min(1).max(64),
    htmlDigest: z.string().min(1).max(64),
    yjsState: z.string().min(1).optional(),
    htmlContent: z.string().min(1).optional(),
    keyEpoch: z.number().int().min(1).optional(),
  })
  .strict();

const deviceCopySchema = z
  .object({
    format: z.enum(deviceCopies.DEVICE_COPY_FORMATS),
    payload: z.string().min(1),
    contentHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    deviceLabel: z.string().min(1).max(80),
    keyEpoch: z.number().int().min(1).optional(),
    reason: z.enum(deviceCopies.DEVICE_COPY_REASONS).optional(),
  })
  .strict();

const settleSchema = z.object({ result: z.enum(['applied', 'released']) }).strict();

const needsChoiceSchema = z.object({ expectedRevision: z.number().int().min(0) }).strict();

const movePageSchema = z.object({
  parentId: z.string().nullish(),
  position: z.number().int().min(0).optional(),
});

const reorderFavoritesSchema = z.object({
  orderedIds: z.array(z.string()).min(1),
});

// ===========================================
// TYPE DEFINITIONS
// ===========================================

interface OrgParams {
  orgId: string;
}

interface PageParams extends OrgParams {
  pageId: string;
}

// ===========================================
// ERROR MAP
// ===========================================

/** An answer that carries page text: no cache may keep it. */
function sent<T>(reply: FastifyReply, data: T) {
  reply.header('Cache-Control', 'no-store');
  return { success: true, data };
}

const errorMap: ErrorMap = {
  PAGE_NOT_FOUND: {
    status: 404,
    code: 'PAGE_NOT_FOUND',
    message: 'Page not found',
  },
  PAGE_READ_ONLY: PAGE_READ_ONLY_ERROR,
  CONTENT_FORMAT_NOT_SUPPORTED: CONTENT_FORMAT_ERROR,
  REVISION_REQUIRED: {
    status: 428,
    code: 'REVISION_REQUIRED',
    message: 'Nothing was saved. Send the contentRevision of the page as expectedRevision.',
  },
  ADOPTION_OFF: {
    status: 409,
    code: 'ADOPTION_OFF',
    message: 'Live adoption is switched off on this server',
  },
  PAGE_ALREADY_SYNCED: {
    status: 409,
    code: 'PAGE_ALREADY_SYNCED',
    message: 'The page is already open for live editing',
  },
  PAGE_NOT_ADOPTABLE: {
    status: 409,
    code: 'PAGE_NOT_ADOPTABLE',
    message: 'This kind of page cannot be adopted',
  },
  ADOPTION_REFUSED: {
    status: 422,
    code: 'ADOPTION_REFUSED',
    message: 'Nothing was changed. The copies do not match the result that was sent.',
  },
  ADOPTION_TOO_LARGE: {
    status: 413,
    code: 'ADOPTION_TOO_LARGE',
    message: 'Nothing was changed. The state is too large to adopt.',
  },
  ADOPTION_IN_PROGRESS: {
    status: 409,
    code: 'ADOPTION_IN_PROGRESS',
    message: 'The same adoption is still running. Try again.',
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 422,
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: 'This Idempotency-Key was already used with a different request',
  },
  PAGE_NOT_SYNCED: {
    status: 409,
    code: 'PAGE_NOT_SYNCED',
    message: 'Nothing was saved. The page is not open for live editing under this history.',
  },
  CONTENT_NOT_ENCRYPTED: {
    status: 422,
    code: 'CONTENT_NOT_ENCRYPTED',
    message: 'Nothing was saved. The workspace is encrypted: send the text as an envelope.',
  },
  CONTENT_FORM_MISMATCH: {
    status: 400,
    code: 'CONTENT_FORM_MISMATCH',
    message: 'Nothing was saved. The text does not have the form of the workspace.',
  },
  INCOMING_COPY_TOO_LARGE: {
    status: 413,
    code: 'INCOMING_COPY_TOO_LARGE',
    message: 'Nothing was saved. The text is too large for a page that is open for live editing.',
  },
  TOO_MANY_INCOMING_COPIES: {
    status: 409,
    code: 'TOO_MANY_INCOMING_COPIES',
    message: 'Nothing was saved. Too many texts wait for this page. A member must settle them.',
  },
  SAVED_COPY_NOT_FOUND: {
    status: 404,
    code: 'SAVED_COPY_NOT_FOUND',
    message: 'Saved copy not found',
  },
  SAVED_COPY_UNREADABLE: {
    status: 422,
    code: 'SAVED_COPY_UNREADABLE',
    message: 'The saved copy cannot be read',
  },
  PAGE_NO_ACCESS: {
    status: 403,
    code: 'PAGE_NO_ACCESS',
    message: 'You cannot read this page',
  },
  INVALID_COPY: {
    status: 400,
    code: 'INVALID_COPY',
    message: 'Nothing was saved. The copy cannot be read.',
  },
  CONTENT_HASH_MISMATCH: {
    status: 400,
    code: 'CONTENT_HASH_MISMATCH',
    message: 'Nothing was saved. The hash does not match the copy.',
  },
  CONTENT_HASH_REQUIRED: {
    status: 400,
    code: 'CONTENT_HASH_REQUIRED',
    message: 'Nothing was saved. The workspace is encrypted: send the keyed hash of the copy.',
  },
  DEVICE_COPY_TOO_LARGE: {
    status: 413,
    code: 'DEVICE_COPY_TOO_LARGE',
    message: 'Nothing was saved. The copy is too large.',
  },
  TOO_MANY_DEVICE_COPIES: {
    status: 409,
    code: 'TOO_MANY_DEVICE_COPIES',
    message: 'Nothing was saved. You already keep too many copies of this page.',
  },
  DEVICE_COPY_STORAGE_FULL: {
    status: 409,
    code: 'DEVICE_COPY_STORAGE_FULL',
    message: 'Nothing was saved. The copies that you keep in this workspace use all the space.',
  },
  INCOMING_COPY_TAKEN: {
    status: 409,
    code: 'INCOMING_COPY_TAKEN',
    message: 'Another member has this text, or it is settled.',
  },
  PAGE_FLUSH_FAILED: {
    status: 503,
    code: 'PAGE_FLUSH_FAILED',
    message: 'The open page could not be stored. Try again.',
  },
  PAGE_HAS_SAVED_TEXT: {
    status: 409,
    code: 'PAGE_HAS_SAVED_TEXT',
    message: 'The page has saved text',
  },
  PAGE_STATE_NOT_FOUND: {
    status: 404,
    code: 'PAGE_STATE_NOT_FOUND',
    message: 'The page has no state',
  },
  PAGE_STATE_UNREADABLE: {
    status: 422,
    code: 'PAGE_STATE_UNREADABLE',
    message: 'The state of the page cannot be read',
  },
  PAGE_IN_TRASH: {
    status: 400,
    code: 'PAGE_IN_TRASH',
    message: 'Cannot perform this operation on a trashed page',
  },
  PAGE_NOT_IN_TRASH: {
    status: 400,
    code: 'PAGE_NOT_IN_TRASH',
    message: 'Page is not in trash',
  },
  PAGE_ALREADY_IN_TRASH: {
    status: 400,
    code: 'PAGE_ALREADY_IN_TRASH',
    message: 'Page is already in trash',
  },
  INVALID_PARENT: {
    status: 400,
    code: 'INVALID_PARENT',
    message: 'Invalid parent page (cannot set page as its own parent or descendant)',
  },
  SLUG_ALREADY_EXISTS: {
    status: 400,
    code: 'SLUG_ALREADY_EXISTS',
    message: 'This public slug is already in use',
  },
  FAVORITE_EXISTS: {
    status: 400,
    code: 'FAVORITE_EXISTS',
    message: 'Page is already in favorites',
  },
  FAVORITE_NOT_FOUND: {
    status: 404,
    code: 'FAVORITE_NOT_FOUND',
    message: 'Favorite not found',
  },
};

/**
 * A page-copy route for the signed-in member: the answer carries page text,
 * so it is sent with no-store, and service errors map through errorMap.
 */
function copyHandler<P extends PageParams>(read: (params: P, userId: string) => Promise<unknown>) {
  return async (request: FastifyRequest & { params: P }, reply: FastifyReply) => {
    try {
      return sent(reply, await read(request.params, getAuthUser(request).id));
    } catch (error) {
      return mapServiceError(error, reply, errorMap);
    }
  };
}

type CopyParams = PageParams & { copyId: string };

/** A conflict names the page as it is now, so that the browser fetches it again. */
function sendAdoptionError(error: unknown, reply: FastifyReply): FastifyReply {
  if (error instanceof adoption.AdoptionConflictError) {
    return reply.status(409).send({
      success: false,
      error: {
        code: 'CONTENT_CHANGED',
        message: 'Nothing was changed. The page changed since you read it.',
        details: {
          contentRevision: error.contentRevision,
          syncState: error.syncState,
          yjsLineage: error.yjsLineage,
        },
      },
    });
  }
  return mapServiceError(error, reply, errorMap);
}

/** The body of a page response: the page and the caller's right to edit it. */
async function pageData(page: Page, request: FastifyRequest) {
  return { page: await withCanEdit(page, getAuthUser(request).id) };
}

// ===========================================
// PAGE ROUTES (registered under /organizations/:orgId/pages)
// ===========================================

export async function pagesRoutes(fastify: FastifyInstance): Promise<void> {
  // The MCP server edits pages with an API token
  allowApiTokens(fastify);
  // All routes require authentication and org access
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);

  // ===========================================
  // PAGE CRUD
  // ===========================================

  /**
   * POST /organizations/:orgId/pages
   * Create a new page
   */
  fastify.post<{ Params: OrgParams }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      const body = createPageSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: body.error.flatten().fieldErrors,
          },
        });
      }

      try {
        const page = await pagesService.createPage(request.params.orgId, getAuthUser(request).id, {
          title: body.data.title,
          parentId: body.data.parentId ?? null,
          icon: body.data.icon ?? null,
          type: body.data.type,
        });

        return reply.status(201).send({
          success: true,
          data: await pageData(page, request),
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * GET /organizations/:orgId/pages
   * Get page tree
   */
  fastify.get<{ Params: OrgParams }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      const pageTree = await pagesService.getPageTree(request.params.orgId);

      reply.header('Cache-Control', 'private, max-age=10');

      return {
        success: true,
        data: { pages: pageTree },
      };
    }
  );

  /**
   * GET /organizations/:orgId/pages/:pageId
   * Get a single page
   */
  fastify.get<{ Params: PageParams }>(
    '/:pageId',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      const page = await pagesService.getPage(request.params.orgId, request.params.pageId);

      if (!page) {
        return reply.status(404).send({
          success: false,
          error: {
            code: 'PAGE_NOT_FOUND',
            message: 'Page not found',
          },
        });
      }

      const data = await pageData(page, request);

      // ETag for conditional requests. canEdit is part of it: a changed grant
      // does not touch updatedAt.
      // The state and the revision too: an adoption must reach a client that holds the old page
      const version = `${page.updatedAt.toISOString()}:${data.page.canEdit}:${page.syncState}:${page.contentRevision}:${page.yjsLineage ?? ''}`;
      const etag = `"${crypto.createHash('md5').update(version).digest('hex')}"`;
      const ifNoneMatch = request.headers['if-none-match'];

      if (ifNoneMatch === etag) {
        return reply.status(304).send();
      }

      reply.header('ETag', etag);

      return {
        success: true,
        data,
      };
    }
  );

  /**
   * PATCH /organizations/:orgId/pages/:pageId
   * Update a page
   */
  fastify.patch<{ Params: PageParams }>(
    '/:pageId',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      const body = updatePageSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: body.error.flatten().fieldErrors,
          },
        });
      }

      // Only a person in a browser session may publish a page to the web
      if (request.apiTokenId !== undefined && body.data.isPublic !== undefined) {
        return reply.status(403).send({
          success: false,
          error: {
            code: 'SESSION_REQUIRED',
            message: 'Changing public access needs a signed-in session, not an API token',
          },
        });
      }

      try {
        const page = await pagesService.updatePage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id,
          {
            title: body.data.title,
            icon: body.data.icon,
            coverUrl: body.data.coverUrl,
            isPublic: body.data.isPublic,
            publicSlug: body.data.publicSlug,
            htmlContent: body.data.htmlContent,
            fromYjs: body.data.fromYjs,
            derived: body.data.derived,
            source: body.data.source,
            yjsLineage: body.data.yjsLineage,
            expectedRevision: body.data.expectedRevision,
            keyEpoch: body.data.keyEpoch,
          }
        );

        if (page.storedAsIncomingCopy) {
          const { storedAsIncomingCopy: _kept, ...unchanged } = page;
          return reply.status(202).send({
            success: true,
            data: {
              ...(await pageData(unchanged, request)),
              code: 'STORED_AS_INCOMING_COPY',
              message:
                'The page is open for live editing. Your text was not applied: it waits for a member to accept it. No other field was changed.',
            },
          });
        }

        return {
          success: true,
          data: await pageData(page, request),
        };
      } catch (error) {
        if (error instanceof PageContentChangedError) {
          return reply.status(409).send({
            success: false,
            error: {
              code: 'CONTENT_CHANGED',
              message: 'Nothing was saved. The page changed since you read it.',
              details: { contentRevision: error.contentRevision },
            },
          });
        }
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * DELETE /organizations/:orgId/pages/:pageId
   * Soft delete (trash) a page
   */
  fastify.delete<{ Params: PageParams }>(
    '/:pageId',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        await pagesService.trashPage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id
        );

        return {
          success: true,
          data: { message: 'Page moved to trash' },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // ===========================================
  // HIERARCHY
  // ===========================================

  /**
   * POST /organizations/:orgId/pages/:pageId/move
   * Move a page to a new parent and/or position
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/move',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      const body = movePageSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: body.error.flatten().fieldErrors,
          },
        });
      }

      try {
        const page = await pagesService.movePage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id,
          { parentId: body.data.parentId, position: body.data.position }
        );

        return {
          success: true,
          data: await pageData(page, request),
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * GET /organizations/:orgId/pages/:pageId/yjs-state
   * The state of a page with no saved text, for the conversion in the browser, or the
   * envelope document of a page
   */
  fastify.get<{ Params: PageParams }>(
    '/:pageId/yjs-state',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        const data = await pagesService.getUnconvertedState(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id
        );

        // Page content, with the encryption at rest removed where the server has the key
        reply.header('Cache-Control', 'no-store');

        return { success: true, data };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * GET /organizations/:orgId/pages/:pageId/content-state
   * The copies of a page that is not SYNCED, for the browser to compare (live adoption)
   */
  fastify.get<{ Params: PageParams }>(
    '/:pageId/content-state',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        const data = await adoption.getContentState(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id
        );
        // Page content with the encryption at rest removed
        return sent(reply, data);
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * POST /organizations/:orgId/pages/:pageId/adoption
   * Make a LEGACY page SYNCED. Needs an Idempotency-Key header.
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/adoption',
    {
      // The state travels as base64: a third more than its bytes. A choice adds the saved text.
      // JSON escaping can make a control character six bytes: the size check of the service must
      // answer before this limit does
      bodyLimit: Math.ceil((env.ADOPTION_MAX_BYTES * 4) / 3) + env.ADOPTION_MAX_BYTES * 6 + 4096,
      // The plugin hooks run after the body is read. Check the caller first, so that a client
      // that is not signed in or not a member cannot make the server read the larger body.
      onRequest: [requireAuth, requireOrgAccess],
    },
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        adoption.assertAdoptionOn();
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
      const body = adoptionSchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      const key = readIdempotencyKey(request.headers);
      if (key === null) return reply.status(400).send(INVALID_IDEMPOTENCY_KEY_BODY);
      if (key === undefined) {
        return reply.status(400).send({
          success: false,
          error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header' },
        });
      }
      try {
        const data = await adoption.adoptPage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id,
          { ...body.data, idempotencyKey: key }
        );
        return sent(reply, data);
      } catch (error) {
        return sendAdoptionError(error, reply);
      }
    }
  );

  /**
   * POST /organizations/:orgId/pages/:pageId/device-copies
   * Keep a copy that a browser held from before the page was live, before it is merged.
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/device-copies',
    {
      // The copy travels as base64: a third more than its bytes
      bodyLimit: Math.ceil((env.DEVICE_COPY_MAX_BYTES * 4) / 3) + 4096,
      onRequest: [requireAuth, requireOrgAccess],
    },
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      const body = deviceCopySchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      try {
        const result = await deviceCopies.storeDeviceCopy({
          orgId: request.params.orgId,
          pageId: request.params.pageId,
          userId: getAuthUser(request).id,
          ...body.data,
        });
        const { created, ...data } = result;
        reply.header('Cache-Control', 'no-store');
        return reply
          .status(created ? 201 : 200)
          .send({ success: true, data: { stored: true, ...data } });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * GET /organizations/:orgId/pages/:pageId/saved-copies
   * The copies that replaced text of the page, for the version history. No payloads.
   */
  fastify.get<{ Params: PageParams }>(
    '/:pageId/saved-copies',
    copyHandler<PageParams>(async ({ orgId, pageId }, userId) => ({
      copies: await savedCopies.listSavedCopies(orgId, pageId, userId),
    }))
  );

  /**
   * GET /organizations/:orgId/pages/:pageId/saved-copies/:copyId
   * The content of one saved copy, for the browser to show or restore.
   */
  fastify.get<{ Params: CopyParams }>(
    '/:pageId/saved-copies/:copyId',
    copyHandler<CopyParams>(({ orgId, pageId, copyId }, userId) =>
      savedCopies.readSavedCopy(orgId, pageId, copyId, userId)
    )
  );

  /**
   * GET /organizations/:orgId/pages/:pageId/incoming-copies
   * The texts that outside clients sent to a live page and that wait for a member.
   */
  fastify.get<{ Params: PageParams }>(
    '/:pageId/incoming-copies',
    copyHandler<PageParams>(async ({ orgId, pageId }, userId) => ({
      copies: await incomingCopies.listIncomingCopies(orgId, pageId, userId),
    }))
  );

  /**
   * POST /organizations/:orgId/pages/:pageId/incoming-copies/:copyId/claim
   * Take one waiting text to apply it. One member wins; the others get 409.
   */
  fastify.post<{ Params: CopyParams }>(
    '/:pageId/incoming-copies/:copyId/claim',
    copyHandler<CopyParams>(({ orgId, pageId, copyId }, userId) =>
      incomingCopies.claimIncomingCopy(orgId, pageId, copyId, userId)
    )
  );

  /**
   * POST /organizations/:orgId/pages/:pageId/incoming-copies/:copyId/settle
   * End a claim: the text is in the page (applied), or the member gave it back (released).
   */
  fastify.post<{ Params: CopyParams }>(
    '/:pageId/incoming-copies/:copyId/settle',
    async (request: FastifyRequest<{ Params: CopyParams }>, reply: FastifyReply) => {
      const body = settleSchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      try {
        await incomingCopies.settleIncomingCopy(
          request.params.orgId,
          request.params.pageId,
          request.params.copyId,
          getAuthUser(request).id,
          body.data.result
        );
        return { success: true, data: { settled: true } };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * POST /organizations/:orgId/pages/:pageId/needs-choice
   * The two copies differ: the page waits for a member to choose. No content changes.
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/needs-choice',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        adoption.assertAdoptionOn();
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
      const body = needsChoiceSchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      try {
        const data = await adoption.markNeedsChoice(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id,
          body.data.expectedRevision
        );
        return { success: true, data };
      } catch (error) {
        return sendAdoptionError(error, reply);
      }
    }
  );

  /**
   * GET /organizations/:orgId/pages/:pageId/ancestors
   * Get page ancestors (for breadcrumbs)
   */
  fastify.get<{ Params: PageParams }>(
    '/:pageId/ancestors',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        const ancestors = await pagesService.getPageAncestors(
          request.params.orgId,
          request.params.pageId
        );

        return {
          success: true,
          data: { ancestors },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * POST /organizations/:orgId/pages/:pageId/duplicate
   * Duplicate a page
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/duplicate',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        const page = await pagesService.duplicatePage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id
        );

        return reply.status(201).send({
          success: true,
          data: await pageData(page, request),
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // ===========================================
  // FAVORITES (on page resource)
  // ===========================================

  /**
   * POST /organizations/:orgId/pages/:pageId/favorite
   * Add page to favorites
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/favorite',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        const favorite = await pagesService.addFavorite(
          getAuthUser(request).id,
          request.params.pageId,
          request.params.orgId
        );

        return reply.status(201).send({
          success: true,
          data: { favorite },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  /**
   * DELETE /organizations/:orgId/pages/:pageId/favorite
   * Remove page from favorites
   */
  fastify.delete<{ Params: PageParams }>(
    '/:pageId/favorite',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        await pagesService.removeFavorite(getAuthUser(request).id, request.params.pageId);

        return {
          success: true,
          data: { message: 'Removed from favorites' },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // ===========================================
  // RESTORE (page in trash)
  // ===========================================

  /**
   * POST /organizations/:orgId/pages/:pageId/restore
   * Restore a page from trash
   */
  fastify.post<{ Params: PageParams }>(
    '/:pageId/restore',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        const page = await pagesService.restorePage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id
        );

        return {
          success: true,
          data: await pageData(page, request),
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}

// ===========================================
// TRASH ROUTES (registered under /organizations/:orgId/trash)
// ===========================================

export async function trashRoutes(fastify: FastifyInstance): Promise<void> {
  allowApiTokens(fastify);
  // All routes require authentication and org access
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);

  /**
   * GET /organizations/:orgId/trash
   * List trashed pages
   */
  fastify.get<{ Params: OrgParams }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams }>, _reply: FastifyReply) => {
      const pages = await pagesService.getTrashedPages(request.params.orgId);

      return {
        success: true,
        data: { pages },
      };
    }
  );

  /**
   * DELETE /organizations/:orgId/trash/:pageId
   * Permanently delete a page
   */
  fastify.delete<{ Params: PageParams }>(
    '/:pageId',
    async (request: FastifyRequest<{ Params: PageParams }>, reply: FastifyReply) => {
      try {
        await pagesService.permanentlyDeletePage(
          request.params.orgId,
          request.params.pageId,
          getAuthUser(request).id
        );

        return {
          success: true,
          data: { message: 'Page permanently deleted' },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}

// ===========================================
// FAVORITES ROUTES (registered under /organizations/:orgId/favorites)
// ===========================================

export async function favoritesRoutes(fastify: FastifyInstance): Promise<void> {
  // All routes require authentication and org access
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);

  /**
   * GET /organizations/:orgId/favorites
   * Get user's favorites
   */
  fastify.get<{ Params: OrgParams }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams }>, _reply: FastifyReply) => {
      const favorites = await pagesService.getUserFavorites(
        request.params.orgId,
        getAuthUser(request).id
      );

      return {
        success: true,
        data: { favorites },
      };
    }
  );

  /**
   * PATCH /organizations/:orgId/favorites/reorder
   * Reorder favorites
   */
  fastify.patch<{ Params: OrgParams }>(
    '/reorder',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      const body = reorderFavoritesSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: body.error.flatten().fieldErrors,
          },
        });
      }

      try {
        await pagesService.reorderFavorites(getAuthUser(request).id, body.data.orderedIds);

        return {
          success: true,
          data: { message: 'Favorites reordered' },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}
