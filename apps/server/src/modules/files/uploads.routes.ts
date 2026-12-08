import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { env } from '../../config/index.js';
import { prisma } from '../../lib/prisma.js';
import { verifyUploadSig } from '../../lib/upload-signing.js';
import { getSessionByToken } from '../../services/session.service.js';

const SESSION_COOKIE_NAME = 'session_token';

/** Upload keys are `<orgId>/<uuid>.<ext>`: anything else is not an upload */
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const FILE_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)?$/;

interface UploadParams {
  orgId: string;
  file: string;
}

/** Checked by verifyUploadSig: a repeated parameter arrives as an array */
interface UploadQuery {
  exp?: unknown;
  sig?: unknown;
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.status(404).send({
    success: false,
    error: { code: 'NOT_FOUND', message: 'File not found' },
  });
}

/**
 * True when the session cookie belongs to an active member of the organisation.
 * Only the cookie counts: an API token (Bearer) never opens an upload.
 */
async function isMember(request: FastifyRequest, orgId: string): Promise<boolean> {
  const token = request.cookies?.[SESSION_COOKIE_NAME];
  if (!token) return false;

  const session = await getSessionByToken(token);
  if (!session || session.user.deletedAt) return false;

  const membership = await prisma.organizationMember.findFirst({
    where: { organizationId: orgId, userId: session.user.id, organization: { deletedAt: null } },
    select: { id: true },
  });
  return membership !== null;
}

/**
 * GET /uploads/:orgId/:file serves a file from local storage to a member of the
 * organisation, or to anyone with a valid signed URL (see lib/upload-signing.ts).
 * Every refusal is a 404, so a caller cannot learn which files exist.
 */
export async function uploadsRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(fastifyStatic, {
    root: path.resolve(env.STORAGE_LOCAL_PATH),
    serve: false,
    // The route sets Cache-Control itself
    cacheControl: false,
  });

  fastify.get<{ Params: UploadParams; Querystring: UploadQuery }>(
    '/uploads/:orgId/:file',
    async (request, reply) => {
      const { orgId, file } = request.params;
      if (!ORG_ID_PATTERN.test(orgId) || !FILE_PATTERN.test(file)) return notFound(reply);

      const uploadPath = `${orgId}/${file}`;
      const { exp, sig } = request.query;
      const allowed = verifyUploadSig(uploadPath, exp, sig) || (await isMember(request, orgId));
      if (!allowed) return notFound(reply);

      reply.header('Cache-Control', `private, max-age=${env.UPLOAD_URL_TTL_SECONDS}`);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cross-Origin-Resource-Policy', 'same-site');
      return reply.sendFile(uploadPath);
    }
  );
}
