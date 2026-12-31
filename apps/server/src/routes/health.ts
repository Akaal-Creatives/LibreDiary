import type { FastifyInstance } from 'fastify';
import type { ApiResponse } from '@librediary/shared';

interface HealthResponse {
  status: 'healthy' | 'unhealthy';
  timestamp: string;
  uptime: number;
  version: string;
}

export async function healthRoutes(fastify: FastifyInstance) {
  // No rate limit: a refused check marks a healthy container as unhealthy
  const options = { config: { rateLimit: false as const } };
  fastify.get<{ Reply: ApiResponse<HealthResponse> }>(
    '/health',
    options,
    async (_request, reply) => {
      const response: ApiResponse<HealthResponse> = {
        success: true,
        data: {
          status: 'healthy',
          timestamp: new Date().toISOString(),
          uptime: process.uptime(),
          version: process.env.APP_VERSION || process.env.npm_package_version || '0.0.0',
        },
      };

      return reply.send(response);
    }
  );
}
