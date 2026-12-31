/** RATE_LIMIT_ENABLED=false relaxes the global limit and keeps the limits of single routes. */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.hoisted(() => {
  vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
  vi.stubEnv('RATE_LIMIT_REQUESTS', '1');
  vi.stubEnv('RATE_LIMIT_AUTH_ATTEMPTS', '1');
});

vi.mock('../../src/lib/prisma.js', () => ({ prisma: {} }));

const { buildApp } = await import('../../src/app.js');

describe('rate limits with RATE_LIMIT_ENABLED=false', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  it('gives every client 10 000 requests instead of RATE_LIMIT_REQUESTS', async () => {
    await app.inject('/api/v1/');
    const answer = await app.inject('/api/v1/');

    expect(answer.statusCode).toBe(200);
    expect(answer.headers['x-ratelimit-limit']).toBe('10000');
  });

  it('still refuses the sign-in after the limit of the auth routes', async () => {
    const login = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        cookies: { csrf_token: 'csrf' },
        headers: { 'x-csrf-token': 'csrf' },
        payload: {},
      });

    expect((await login()).statusCode).toBe(400);
    expect((await login()).statusCode).toBe(429);
  });
});
