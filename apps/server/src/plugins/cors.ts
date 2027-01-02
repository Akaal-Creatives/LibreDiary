import cors from '@fastify/cors';
import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { env } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { KEY_EPOCH_HEADER } from '../utils/key-epoch.js';

const allowedOrigins = env.CORS_ORIGIN.split(',')
  .map((o) => o.trim())
  .filter((origin) => {
    if (!origin) return false;
    try {
      new URL(origin);
      return true;
    } catch {
      logger.warn('[cors] ignoring malformed CORS origin: %s', origin);
      return false;
    }
  });

const originOf = (url: string) => new URL(url).origin;

/** The configured web origins: those of CORS, and the app's own addresses. */
const webOrigins = new Set(
  [...allowedOrigins, env.APP_URL, env.FRONTEND_URL]
    .filter((url): url is string => !!url)
    .map(originOf)
);

/**
 * Whether a WebSocket upgrade may come from `origin`. CORS does not apply to a
 * WebSocket, and the browser sends the session cookie with it. A client with no
 * Origin is not a browser, so no other site makes it use a member's cookie.
 * `host` is the one the request asked for: a proxy can serve the web app and
 * the API there under an address that is not configured.
 */
export function isAllowedWebSocketOrigin(origin: string | undefined, host: string): boolean {
  if (origin === undefined) return true;
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return webOrigins.has(url.origin) || (!!url.host && url.host === host.toLowerCase());
}

export const corsPlugin = fp(
  async function corsPluginInner(fastify: FastifyInstance) {
    await fastify.register(cors, {
      origin: allowedOrigins,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'X-CSRF-Token',
        'Idempotency-Key',
      ],
      exposedHeaders: ['X-CSRF-Token', 'Retry-After', KEY_EPOCH_HEADER],
    });
  },
  { name: 'cors-plugin' }
);
