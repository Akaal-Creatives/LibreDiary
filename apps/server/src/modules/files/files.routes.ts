import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { MultipartFields } from '@fastify/multipart';
import { z } from 'zod';
import * as filesService from './files.service.js';
import type { FileUploadOptions } from './files.service.js';
import type { OrgRole } from '../../generated/prisma/client.js';
import { requireAuth } from '../auth/auth.middleware.js';
import { allowApiTokens } from '../auth/api-token-access.js';
import { requireOrgAccess } from '../organizations/organizations.middleware.js';
import {
  getAuthUser,
  mapServiceError,
  PAGE_READ_ONLY_ERROR,
  sendValidationError,
  type ErrorMap,
} from '../../utils/errors.js';
import { KEY_EPOCH_HEADER } from '../../utils/key-epoch.js';
import { INVALID_IDEMPOTENCY_KEY_BODY, readIdempotencyKey } from '../../utils/idempotency.js';

// ===========================================
// TYPE DEFINITIONS
// ===========================================

interface OrgParams {
  orgId: string;
}

interface FileParams extends OrgParams {
  fileId: string;
}

interface ListQuery {
  pageId?: string;
}

const uploadFieldsSchema = z.object({
  pageId: z.string().optional(),
  encrypted: z.enum(['true', 'false']).optional(),
  purpose: z.enum(['logo']).optional(),
  // The number of the workspace key that sealed the file
  keyEpoch: z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .transform(Number)
    .optional(),
});

/** The text fields of a multipart request, by name. */
function textFields(fields: MultipartFields): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([name, part]) =>
      part && 'value' in part ? [[name, part.value]] : []
    )
  );
}

/** Undefined for an upload with no field that matters. Only an owner or admin sends a logo. */
function uploadOptions(
  { pageId, encrypted, purpose, keyEpoch }: z.infer<typeof uploadFieldsSchema>,
  role: OrgRole | undefined
): FileUploadOptions | undefined {
  const options: FileUploadOptions = {
    ...(pageId && { pageId }),
    ...(encrypted === 'true' && { encrypted: true, ...(keyEpoch && { keyEpoch }) }),
    ...(purpose === 'logo' && (role === 'OWNER' || role === 'ADMIN') && { logo: true }),
  };
  return Object.keys(options).length > 0 ? options : undefined;
}

// ===========================================
// ERROR MAP
// ===========================================

const errorMap: ErrorMap = {
  PAGE_READ_ONLY: PAGE_READ_ONLY_ERROR,
  PAGE_NOT_FOUND: {
    status: 404,
    code: 'PAGE_NOT_FOUND',
    message: 'Page not found',
  },
  FILE_NOT_FOUND: {
    status: 404,
    code: 'FILE_NOT_FOUND',
    message: 'File not found',
  },
  FILE_TOO_LARGE: {
    status: 413,
    code: 'FILE_TOO_LARGE',
    message: 'File exceeds maximum size limit',
  },
  // The multipart plugin cut the file off before the size check
  'request file too large': {
    status: 413,
    code: 'FILE_TOO_LARGE',
    message: 'File exceeds maximum size limit',
  },
  FILE_NOT_ENCRYPTED: {
    status: 422,
    code: 'FILE_NOT_ENCRYPTED',
    message: 'This workspace is encrypted, and the file is not',
  },
  FILE_TYPE_NOT_ALLOWED: {
    status: 415,
    code: 'FILE_TYPE_NOT_ALLOWED',
    message: 'This file type is not allowed for security reasons',
  },
  FILE_UPLOAD_IN_PROGRESS: {
    status: 409,
    code: 'FILE_UPLOAD_IN_PROGRESS',
    message: 'An upload with this Idempotency-Key is still running',
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 422,
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: 'Idempotency-Key was already used with another file',
  },
};

// ===========================================
// FILE ROUTES
// ===========================================

export async function filesRoutes(fastify: FastifyInstance): Promise<void> {
  // All routes require authentication and org access
  // The MCP server calls these routes with an API token
  allowApiTokens(fastify);
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);

  // --- Upload file (multipart) ---

  fastify.post<{ Params: OrgParams }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams }>, reply: FastifyReply) => {
      // Optional: the web app sends it for an image queued offline
      const key = readIdempotencyKey(request.headers);
      if (key === null) return reply.status(400).send(INVALID_IDEMPOTENCY_KEY_BODY);
      try {
        const data = await request.file();
        if (!data) {
          return reply.status(400).send({
            success: false,
            error: {
              code: 'NO_FILE',
              message: 'No file provided',
            },
          });
        }

        const buffer = await data.toBuffer();
        // A repeated field arrives as an array and has no value here
        const fields = uploadFieldsSchema.safeParse(textFields(data.fields));
        if (!fields.success) return sendValidationError(reply, fields.error);
        const options = uploadOptions(fields.data, request.membership?.role);

        const upload = {
          buffer,
          originalName: data.filename,
          mimeType: data.mimetype,
          size: buffer.length,
        };
        const userId = getAuthUser(request).id;

        if (key !== undefined) {
          const result = await filesService.uploadFileOnce(
            request.params.orgId,
            userId,
            upload,
            key,
            options
          );
          return reply.status(result.status).send({ success: true, data: result.body });
        }

        const file = await filesService.uploadFile(request.params.orgId, userId, upload, options);

        return reply.status(201).send({
          success: true,
          data: { file },
        });
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- List files ---

  fastify.get<{ Params: OrgParams; Querystring: ListQuery }>(
    '/',
    async (request: FastifyRequest<{ Params: OrgParams; Querystring: ListQuery }>) => {
      const { pageId } = request.query;
      const files = await filesService.listFiles(
        request.params.orgId,
        pageId ? { pageId } : undefined
      );

      return {
        success: true,
        data: { files },
      };
    }
  );

  // --- Upload limits ---

  fastify.get('/limits', async () => ({
    success: true,
    data: { limits: filesService.getUploadLimits() },
  }));

  // --- Get file metadata ---

  fastify.get<{ Params: FileParams }>(
    '/:fileId',
    async (request: FastifyRequest<{ Params: FileParams }>, reply: FastifyReply) => {
      try {
        const file = await filesService.getFile(request.params.orgId, request.params.fileId);

        return {
          success: true,
          data: { file },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Download file ---

  fastify.get<{ Params: FileParams }>(
    '/:fileId/download',
    async (request: FastifyRequest<{ Params: FileParams }>, reply: FastifyReply) => {
      try {
        const result = await filesService.downloadFile(request.params.orgId, request.params.fileId);

        return reply
          .header('content-type', result.mimeType)
          .header('x-content-type-options', 'nosniff')
          .header(KEY_EPOCH_HEADER, String(result.keyEpoch))
          .header(
            'content-disposition',
            `attachment; filename="${encodeURIComponent(result.filename)}"`
          )
          .send(result.buffer);
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );

  // --- Delete file ---

  fastify.delete<{ Params: FileParams }>(
    '/:fileId',
    async (request: FastifyRequest<{ Params: FileParams }>, reply: FastifyReply) => {
      try {
        await filesService.deleteFile(
          request.params.orgId,
          request.params.fileId,
          getAuthUser(request).id
        );

        return {
          success: true,
          data: { message: 'File deleted' },
        };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}
