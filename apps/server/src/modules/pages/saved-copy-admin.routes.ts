import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/auth.middleware.js';
import { requireOrgAccess, requireOrgRole } from '../organizations/organizations.middleware.js';
import { getAuthUser, mapServiceError, type ErrorMap } from '../../utils/errors.js';
import { logAudit } from '../audit/audit.service.js';
import * as admin from './saved-copy-admin.service.js';

interface OrgParams {
  orgId: string;
}

const errorMap: ErrorMap = {
  INVALID_DATE: {
    status: 400,
    code: 'INVALID_DATE',
    message: 'Give a past date as an ISO 8601 UTC time',
  },
};

/** Saved copies of a whole workspace, for its owners and admins. */
export async function savedCopyAdminRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', requireAuth);
  fastify.addHook('preHandler', requireOrgAccess);
  fastify.addHook('preHandler', requireOrgRole('ADMIN'));
  fastify.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
  });

  /** GET /organizations/:orgId/saved-copies: count, size and the pages that wait for a choice. */
  fastify.get<{ Params: OrgParams }>('/', async (request) => ({
    success: true,
    data: await admin.getSavedCopiesSummary(request.params.orgId),
  }));

  /** DELETE /organizations/:orgId/saved-copies?before=: delete copies older than the date. */
  fastify.delete<{ Params: OrgParams; Querystring: { before?: string } }>(
    '/',
    async (request, reply) => {
      const { orgId } = request.params;
      try {
        const before = admin.parseCutoff(request.query.before);
        const deleted = await admin.deleteSavedCopiesBefore(orgId, before);
        logAudit({
          action: 'SAVED_COPIES_DELETED',
          userId: getAuthUser(request).id,
          organizationId: orgId,
          resourceType: 'organization',
          resourceId: orgId,
          metadata: { before: before.toISOString(), deleted },
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'] ?? null,
        });
        return { success: true, data: { deleted } };
      } catch (error) {
        return mapServiceError(error, reply, errorMap);
      }
    }
  );
}
