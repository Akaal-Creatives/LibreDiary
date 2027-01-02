import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import * as templatesService from './templates.service.js';
import { seedBuiltInTemplates } from './templates-seed.service.js';
import { requireAuth } from '../auth/auth.middleware.js';
import { requireOrgAccess } from '../organizations/organizations.middleware.js';
import { getAuthUser, mapServiceError, type ErrorMap } from '../../utils/errors.js';
import { CONTENT_FORMAT_ERROR } from '../../utils/content-format.js';
import { isValidIdempotencyKey } from '../../utils/idempotency.js';
import {
  importNotionTemplates,
  NotionImportError,
  type NotionImportErrorCode,
} from './notion-import/notion-import.service.js';
import { ZipImportError, type ZipErrorCode } from './notion-import/zip-reader.js';

// ===========================================
// REQUEST SCHEMAS
// ===========================================

const createTemplateSchema = z.object({
  name: z.string().min(1).max(200).trim(),
  description: z.string().max(1000).optional(),
  icon: z.string().max(50).optional(),
  category: z.string().max(50).optional(),
});

const createFromPageSchema = z.object({
  pageId: z.string().min(1),
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(1000).optional(),
  icon: z.string().max(50).optional(),
  category: z.string().max(50).optional(),
});

const updateTemplateSchema = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(1000).nullable().optional(),
  icon: z.string().max(50).nullable().optional(),
  category: z.string().max(50).nullable().optional(),
});

const useTemplateSchema = z.object({
  title: z.string().max(500).optional(),
  parentId: z.string().nullable().optional(),
  sealedState: z.base64().min(1).optional(),
  // The number of the workspace key that sealed sealedState
  keyEpoch: z.number().int().min(1).optional(),
});

// ===========================================
// TYPE DEFINITIONS
// ===========================================

interface OrgParams {
  orgId: string;
}

interface TemplateParams extends OrgParams {
  templateId: string;
}

interface ListQuery {
  category?: string;
  search?: string;
}

// ===========================================
// ERROR MAP
// ===========================================

const errorMap: ErrorMap = {
  CONTENT_FORMAT_NOT_SUPPORTED: CONTENT_FORMAT_ERROR,
  TEMPLATE_NOT_FOUND: {
    status: 404,
    code: 'TEMPLATE_NOT_FOUND',
    message: 'Template not found',
  },
  PAGE_NOT_FOUND: {
    status: 404,
    code: 'PAGE_NOT_FOUND',
    message: 'Page not found',
  },
  PAGE_FLUSH_FAILED: {
    status: 503,
    code: 'PAGE_FLUSH_FAILED',
    message: 'Nothing was saved. The open page could not be stored. Try again.',
  },
  TEMPLATE_NOT_BUILT_IN: {
    status: 403,
    code: 'TEMPLATE_NOT_BUILT_IN',
    message: 'The server sends the state of a built-in template only',
  },
  TEMPLATE_STATE_NOT_FOUND: {
    status: 404,
    code: 'TEMPLATE_STATE_NOT_FOUND',
    message: 'This template has no stored state',
  },
  SEALED_STATE_NOT_ALLOWED: {
    status: 400,
    code: 'SEALED_STATE_NOT_ALLOWED',
    message: 'Nothing was created. This template does not take a sealed state.',
  },
  SEALED_STATE_REFUSED: {
    status: 400,
    code: 'SEALED_STATE_REFUSED',
    message: 'Nothing was created. The sealed state is not correct or it is too large.',
  },
  PAGE_IN_TRASH: {
    status: 400,
    code: 'PAGE_IN_TRASH',
    message: 'Cannot perform this operation on a trashed page',
  },
  FILE_TOO_LARGE: {
    status: 413,
    code: 'FILE_TOO_LARGE',
    message: 'An image in the zip is larger than the upload limit',
  },
  FILE_TYPE_NOT_ALLOWED: {
    status: 400,
    code: 'FILE_TYPE_NOT_ALLOWED',
    message: 'An image in the zip has a file type that is not allowed',
  },
  CANNOT_DELETE_BUILTIN: {
    status: 400,
    code: 'CANNOT_DELETE_BUILTIN',
    message: 'Cannot delete a built-in template',
  },
};

// ===========================================
// NOTION IMPORT
// ===========================================

const NOTION_IMPORT_MAX_BYTES = 25 * 1024 * 1024;

const ZIP_ERROR_STATUS: Record<ZipErrorCode, number> = {
  NOT_A_ZIP: 400,
  ZIP_UNSAFE_PATH: 400,
  ZIP_TOO_LARGE: 413,
  ZIP_TOO_MANY_FILES: 413,
};

const IMPORT_ERROR_STATUS: Record<NotionImportErrorCode, number> = {
  ENCRYPTED_ORG: 403,
  NO_PAGES: 422,
  TOO_MANY_PAGES: 413,
  TOO_MANY_IMAGES: 413,
  IDEMPOTENCY_KEY_REUSED: 422,
  IMPORT_IN_PROGRESS: 409,
};

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ success: false, error: { code, message } });
}

// ===========================================
// TEMPLATE ROUTES
// ===========================================

export async function templatesRoutes(fastify: FastifyInstance): Promise<void> {
  // All routes require authentication and org access
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);

  // --- Create template ---

  fastify.post<{ Params: OrgParams }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      const body = createTemplateSchema.safeParse(request.body);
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
        const template = await templatesService.createTemplate(
          request.params.orgId,
          getAuthUser(request).id,
          body.data
        );

        return reply.status(201).send({
          success: true,
          data: { template },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Create template from page ---

  fastify.post<{ Params: OrgParams }>(
    '/from-page',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      const body = createFromPageSchema.safeParse(request.body);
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
        const { pageId, ...input } = body.data;
        const template = await templatesService.createTemplateFromPage(
          request.params.orgId,
          getAuthUser(request).id,
          pageId,
          Object.keys(input).length > 0 ? input : undefined
        );

        return reply.status(201).send({
          success: true,
          data: { template },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- List templates ---

  fastify.get<{ Params: OrgParams; Querystring: ListQuery }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams; Querystring: ListQuery }>) => {
      const { category, search } = request.query;
      const templates = await templatesService.getTemplates(request.params.orgId, {
        category,
        search,
      });

      return {
        success: true,
        data: { templates },
      };
    }
  );

  // --- Get single template ---

  fastify.get<{ Params: TemplateParams }>(
    '/:templateId',
    async (request: FastifyRequest<{ Params: TemplateParams }>, reply: FastifyReply) => {
      try {
        const template = await templatesService.getTemplate(
          request.params.orgId,
          request.params.templateId
        );

        return {
          success: true,
          data: { template },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Get the state of a built-in template ---

  fastify.get<{ Params: TemplateParams }>(
    '/:templateId/yjs-state',
    async (request: FastifyRequest<{ Params: TemplateParams }>, reply: FastifyReply) => {
      try {
        const { orgId, templateId } = request.params;
        return { success: true, data: await templatesService.getBuiltInState(orgId, templateId) };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Update template ---

  fastify.patch<{ Params: TemplateParams }>(
    '/:templateId',
    async (request: FastifyRequest<{ Params: TemplateParams }>, reply: FastifyReply) => {
      const body = updateTemplateSchema.safeParse(request.body);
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
        const template = await templatesService.updateTemplate(
          request.params.orgId,
          request.params.templateId,
          body.data
        );

        return {
          success: true,
          data: { template },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Delete template ---

  fastify.delete<{ Params: TemplateParams }>(
    '/:templateId',
    async (request: FastifyRequest<{ Params: TemplateParams }>, reply: FastifyReply) => {
      try {
        await templatesService.deleteTemplate(request.params.orgId, request.params.templateId);

        return {
          success: true,
          data: { message: 'Template deleted' },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Seed built-in templates ---

  fastify.post<{ Params: OrgParams }>(
    '/seed',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      try {
        const created = await seedBuiltInTemplates(request.params.orgId, getAuthUser(request).id);

        return reply.status(201).send({
          success: true,
          data: { created },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Create page from template ---

  fastify.post<{ Params: TemplateParams }>(
    '/:templateId/use',
    async (request: FastifyRequest<{ Params: TemplateParams }>, reply: FastifyReply) => {
      const body = useTemplateSchema.safeParse(request.body);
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
        const { sealedState, ...input } = body.data;
        const page = await templatesService.createPageFromTemplate(
          request.params.orgId,
          getAuthUser(request).id,
          request.params.templateId,
          { ...input, ...(sealedState && { sealedState: Buffer.from(sealedState, 'base64') }) }
        );

        return reply.status(201).send({
          success: true,
          data: { page },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Import a Notion export (zip) as templates ---

  fastify.post<{ Params: OrgParams }>(
    '/import/notion',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      const key = request.headers['idempotency-key'];
      if (!isValidIdempotencyKey(key)) {
        return sendError(
          reply,
          400,
          'IDEMPOTENCY_KEY_REQUIRED',
          'Send an Idempotency-Key header (8 to 128 letters, digits, - or _)'
        );
      }

      let zip: Buffer;
      try {
        const data = await request.file({
          limits: { fileSize: NOTION_IMPORT_MAX_BYTES, files: 1 },
        });
        if (!data) return sendError(reply, 400, 'NO_FILE', 'No file provided');
        zip = await data.toBuffer();
      } catch (error) {
        if ((error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
          return sendError(reply, 413, 'ZIP_TOO_LARGE', 'The zip is larger than 25 MB');
        }
        throw error;
      }

      try {
        const result = await importNotionTemplates(
          request.params.orgId,
          getAuthUser(request).id,
          zip,
          key
        );
        return reply.status(result.status).send({ success: true, data: result.body });
      } catch (error) {
        if (error instanceof ZipImportError) {
          return sendError(reply, ZIP_ERROR_STATUS[error.code], error.code, error.message);
        }
        if (error instanceof NotionImportError) {
          return sendError(reply, IMPORT_ERROR_STATUS[error.code], error.code, error.message);
        }
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}
