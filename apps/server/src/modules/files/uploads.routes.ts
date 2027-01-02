import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { env } from '../../config/index.js';
import { prisma } from '../../lib/prisma.js';
import { verifyUploadSig } from '../../lib/upload-signing.js';
import { FIRST_KEY_EPOCH, KEY_EPOCH_HEADER } from '../../utils/key-epoch.js';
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
 * The organisation, when the session cookie belongs to an active member of it, else null.
 * Only the cookie counts: an API token (Bearer) never opens an upload.
 */
async function organizationOfMember(
  request: FastifyRequest,
  orgId: string
): Promise<{ keyEpoch: number } | null> {
  const token = request.cookies?.[SESSION_COOKIE_NAME];
  if (!token) return null;

  const session = await getSessionByToken(token);
  if (!session || session.user.deletedAt) return null;

  const membership = await prisma.organizationMember.findFirst({
    where: { organizationId: orgId, userId: session.user.id, organization: { deletedAt: null } },
    select: { organization: { select: { keyEpoch: true } } },
  });
  return membership?.organization ?? null;
}

/** The key that sealed a file, and the object with its bytes. The address is not always that. */
async function storedFile(uploadPath: string, orgId: string) {
  const file = await prisma.file.findFirst({
    where: { organizationId: orgId, storagePath: uploadPath },
    select: { keyEpoch: true, contentPath: true },
  });
  return {
    keyEpoch: file?.keyEpoch ?? FIRST_KEY_EPOCH,
    object: file?.contentPath ?? uploadPath,
  };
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
      let object = uploadPath;
      // A signed URL is for a public page: its reader has no workspace key to choose
      if (verifyUploadSig(uploadPath, exp, sig)) {
        ({ object } = await storedFile(uploadPath, orgId));
      } else {
        const organization = await organizationOfMember(request, orgId);
        if (!organization) return notFound(reply);
        // Before the workspace got a second key there is nothing to look up: this route also
        // serves each image of a readable workspace
        if (organization.keyEpoch !== FIRST_KEY_EPOCH) {
          const file = await storedFile(uploadPath, orgId);
          object = file.object;
          if (file.keyEpoch !== FIRST_KEY_EPOCH) {
            reply.header(KEY_EPOCH_HEADER, String(file.keyEpoch));
          }
        }
      }

      reply.header('Cache-Control', `private, max-age=${env.UPLOAD_URL_TTL_SECONDS}`);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cross-Origin-Resource-Policy', 'same-site');
      return reply.sendFile(object);
    }
  );
}
