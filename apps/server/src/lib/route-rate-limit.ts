import type { FastifyRequest } from 'fastify';

/**
 * Route options with a limit of its own, in place of the global one. The values
 * come from the config. The limit counts for each client address, or for each `key`.
 */
export function routeRateLimit(
  max: number,
  windowSeconds: number,
  key?: (request: FastifyRequest) => string
) {
  return {
    config: {
      rateLimit: { max, timeWindow: windowSeconds * 1000, ...(key && { keyGenerator: key }) },
    },
  };
}
