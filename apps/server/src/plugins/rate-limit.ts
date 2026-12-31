import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { env } from '../config/index.js';

async function rateLimitPluginImpl(fastify: FastifyInstance) {
  // Always register the plugin so that per-route rate limits (e.g. on
  // auth endpoints) are enforced even when the global rate limit is relaxed.
  // When RATE_LIMIT_ENABLED is false, the global limit takes the much higher
  // RATE_LIMIT_DISABLED_* values while the stricter per-route limits stay active.
  const [globalMax, globalWindow] = env.RATE_LIMIT_ENABLED
    ? [env.RATE_LIMIT_REQUESTS, env.RATE_LIMIT_WINDOW]
    : [env.RATE_LIMIT_DISABLED_REQUESTS, env.RATE_LIMIT_DISABLED_WINDOW];

  await fastify.register(rateLimit, {
    max: globalMax,
    timeWindow: globalWindow * 1000,
    allowList: [],
    // The plugin throws this object: without a statusCode Fastify answers 500
    errorResponseBuilder: (_request, context) => ({
      statusCode: context.statusCode,
      success: false,
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: `Too many requests. Please try again in ${Math.ceil(context.ttl / 1000)} seconds.`,
      },
    }),
  });
}

// Wrap with fastify-plugin so that the limits reach the routes of the whole application
export const rateLimitPlugin = fp(rateLimitPluginImpl, {
  name: 'rate-limit-plugin',
});
