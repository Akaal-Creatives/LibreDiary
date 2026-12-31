/**
 * The rate limits of the real application. A test that registers the plugin on an app
 * of its own cannot see whether the plugin reaches the routes of app.ts, so this one goes
 * through buildApp(). Its own file: the counters live in memory and the limits come from
 * the config at import.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { FastifyInstance } from 'fastify';

const GLOBAL_REQUESTS = 6;
const AUTH_ATTEMPTS = 3;
const REKEY_ATTEMPTS = 2;

vi.hoisted(() => {
  vi.stubEnv('RATE_LIMIT_ENABLED', 'true');
  vi.stubEnv('RATE_LIMIT_REQUESTS', '6');
  vi.stubEnv('RATE_LIMIT_WINDOW', '60');
  vi.stubEnv('RATE_LIMIT_AUTH_ATTEMPTS', '3');
  vi.stubEnv('RATE_LIMIT_AUTH_DECAY_SECONDS', '300');
  vi.stubEnv('RATE_LIMIT_E2EE_REKEY_ATTEMPTS', '2');
  vi.stubEnv('RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS', '120');
});

const recoverKeys = vi.hoisted(() => vi.fn());

vi.mock('../../src/lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../../src/modules/audit/audit.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAudit: vi.fn(),
}));
vi.mock('../../src/modules/encryption/encryption.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recoverKeys,
}));
// The session token names the user
vi.mock('../../src/services/session.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSessionByToken: async (token: string) => ({
    id: `session-${token}`,
    user: { id: token, email: `${token}@example.com`, name: null, deletedAt: null },
  }),
  touchSession: async () => undefined,
}));

const { buildApp } = await import('../../src/app.js');

type Answer = Awaited<ReturnType<FastifyInstance['inject']>>;

function expectRefused(answer: Answer, windowSeconds: number) {
  expect(answer.statusCode).toBe(429);
  const retryAfter = Number(answer.headers['retry-after']);
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(windowSeconds);
  expect(answer.json()).toMatchObject({
    success: false,
    error: { code: 'RATE_LIMIT_EXCEEDED' },
  });
}

describe('rate limits of the application', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    recoverKeys.mockReset().mockRejectedValue(new Error('Recovery key does not match'));
  });

  const get = (url: string, ip: string) => app.inject({ url, remoteAddress: ip });

  const post = (url: string, ip: string, payload: object, token?: string) =>
    app.inject({
      method: 'POST',
      url,
      remoteAddress: ip,
      cookies: { csrf_token: 'csrf', ...(token && { session_token: token }) },
      headers: { 'x-csrf-token': 'csrf' },
      payload,
    });

  it('limits all routes together, for each client address', async () => {
    const ip = '192.0.2.1';
    for (let i = 0; i < GLOBAL_REQUESTS; i++) {
      const answer = await get(i % 2 ? '/api/v1/' : '/version', ip);
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['x-ratelimit-limit']).toBe(String(GLOBAL_REQUESTS));
    }

    expectRefused(await get('/api/v1/', ip), 60);
    expectRefused(await get('/version', ip), 60);
    expect((await get('/api/v1/', '192.0.2.2')).statusCode).toBe(200);
  });

  it('lets a web app on another origin read Retry-After', async () => {
    const ip = '192.0.2.3';
    const answer = async () =>
      app.inject({
        url: '/api/v1/',
        remoteAddress: ip,
        headers: { origin: 'http://localhost:5173' },
      });
    for (let i = 0; i < GLOBAL_REQUESTS; i++) await answer();

    const refused = await answer();

    expectRefused(refused, 60);
    expect(refused.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(refused.headers['access-control-expose-headers']).toContain('Retry-After');
  });

  it('never refuses a health check', async () => {
    const ip = '127.0.0.1';
    for (let i = 0; i <= GLOBAL_REQUESTS; i++) await get('/api/v1/', ip);
    expectRefused(await get('/api/v1/', ip), 60);

    for (let i = 0; i < GLOBAL_REQUESTS * 2; i++) {
      expect((await get('/health', ip)).statusCode).toBe(200);
    }
    expect((await app.inject({ method: 'HEAD', url: '/health' })).statusCode).toBe(200);
  });

  it('refuses the sign-in after the limit of the auth routes', async () => {
    const ip = '192.0.2.10';
    const login = () => post('/api/v1/auth/login', ip, {});
    for (let i = 0; i < AUTH_ATTEMPTS; i++) expect((await login()).statusCode).toBe(400);

    expectRefused(await login(), 300);
    // Another route has its own counter
    expect((await post('/api/v1/auth/register', ip, {})).statusCode).toBe(400);
  });

  it('refuses the upgrade of a live connection over the global limit', async () => {
    const ip = '192.0.2.20';
    for (let i = 0; i < GLOBAL_REQUESTS; i++) await get('/api/v1/', ip);

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const refused = await new Promise<IncomingMessage>((resolve, reject) => {
      const upgrade = httpRequest(`${address}/collaboration/org/page`, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'x-forwarded-for': ip,
        },
      });
      upgrade.on('response', resolve);
      upgrade.on('upgrade', () => reject(new Error('The upgrade was accepted')));
      upgrade.on('error', reject);
      upgrade.end();
    });

    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    refused.resume();
  });

  describe('POST /encryption/recover', () => {
    const body = {
      currentRecoveryKeyHash: 'old-hash',
      encryptedPrivateKey: 'wrapped',
      keySalt: 'salt',
      keyParams: { memoryLimit: 65536, opsLimit: 3 },
      recoveryEncryptedMasterKey: { version: 1, iv: 'iv', ciphertext: 'ct' },
      recoverySalt: 'rsalt',
      recoveryKeyHash: 'new-hash',
    };
    const recover = (user: string, ip: string) =>
      post('/api/v1/encryption/recover', ip, body, user);

    it('refuses the attempt after the limit and does not call the service', async () => {
      for (let i = 0; i < REKEY_ATTEMPTS; i++) {
        expect((await recover('user-a', '192.0.2.30')).statusCode).toBe(403);
      }
      expect(recoverKeys).toHaveBeenCalledTimes(REKEY_ATTEMPTS);

      expectRefused(await recover('user-a', '192.0.2.30'), 120);
      // A new address does not give the same user new attempts
      expectRefused(await recover('user-a', '192.0.2.31'), 120);
      expect(recoverKeys).toHaveBeenCalledTimes(REKEY_ATTEMPTS);
    });

    it('counts two users at one address separately', async () => {
      const ip = '192.0.2.40';
      for (let i = 0; i < REKEY_ATTEMPTS; i++) await recover('user-b', ip);
      expectRefused(await recover('user-b', ip), 120);

      expect((await recover('user-c', ip)).statusCode).toBe(403);
      expect(recoverKeys).toHaveBeenLastCalledWith('user-c', expect.anything());
    });
  });
});
