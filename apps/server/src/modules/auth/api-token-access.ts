import type { FastifyInstance, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The route accepts an API token (Authorization: Bearer). Without it, a session only. */
    apiToken?: boolean;
  }
}

/** Route options that let an API token call one route */
export const apiTokenRoute = { config: { apiToken: true } };

/**
 * Lets an API token call every route that this plugin registers after the call.
 * Routes of other plugins are not changed (the hook is encapsulated).
 */
export function allowApiTokens(fastify: FastifyInstance): void {
  fastify.addHook('onRoute', (routeOptions) => {
    routeOptions.config = { ...routeOptions.config, apiToken: true };
  });
}

/**
 * The raw API token of a request that uses Bearer authentication, else undefined.
 * The CSRF check skips exactly these requests, so requireAuth must never let them
 * fall back to the session cookie.
 */
export function readBearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
}
