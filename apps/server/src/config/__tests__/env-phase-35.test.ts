import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

async function load(values: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('EXIT');
  }) as never);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const { env } = await import('../env.js');
    return { env, exit };
  } catch (error) {
    if (error instanceof Error && error.message === 'EXIT') return { env: null, exit };
    throw error;
  }
}

const UNSET = undefined as unknown as string;

describe('limits of phase 35', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
    for (const name of [
      'DEVICE_COPY_MAX_BYTES',
      'DEVICE_COPY_MAX_PER_USER_PAGE',
      'DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER',
      'INCOMING_COPY_CLAIM_LEASE_SECONDS',
      'WEBSOCKET_MAX_PAYLOAD_BYTES',
      'COLLAB_ACCESS_RECHECK_SECONDS',
      'STORE_RETRY_DELAY_MS',
      'STORE_RETRY_MAX_DELAY_MS',
      'STORE_RETRY_MAX_ATTEMPTS',
      'ADOPTION_MAX_BYTES',
    ]) {
      vi.stubEnv(name, UNSET);
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('starts with the defaults when nothing is set', async () => {
    const { env } = await load({});

    expect(env).toMatchObject({
      DEVICE_COPY_MAX_BYTES: 8388608,
      DEVICE_COPY_MAX_PER_USER_PAGE: 20,
      DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER: 67108864,
      INCOMING_COPY_CLAIM_LEASE_SECONDS: 300,
      WEBSOCKET_MAX_PAYLOAD_BYTES: 16777216,
      COLLAB_ACCESS_RECHECK_SECONDS: 30,
      STORE_RETRY_DELAY_MS: 2000,
      STORE_RETRY_MAX_DELAY_MS: 60000,
      STORE_RETRY_MAX_ATTEMPTS: 12,
    });
  });

  it.each([
    'DEVICE_COPY_MAX_BYTES',
    'DEVICE_COPY_MAX_PER_USER_PAGE',
    'DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER',
    'INCOMING_COPY_CLAIM_LEASE_SECONDS',
    'WEBSOCKET_MAX_PAYLOAD_BYTES',
    'COLLAB_ACCESS_RECHECK_SECONDS',
    'STORE_RETRY_DELAY_MS',
    'STORE_RETRY_MAX_DELAY_MS',
    'STORE_RETRY_MAX_ATTEMPTS',
  ])('stops the start for a bad %s', async (name) => {
    for (const value of ['', '0', '-5', 'many', '1.5']) {
      const { env, exit } = await load({ [name]: value });
      expect(env, `${name}=${value}`).toBeNull();
      expect(exit).toHaveBeenCalledWith(1);
    }
  });

  it('stops the start when the socket limit is below the adoption limit plus headroom', async () => {
    const { env } = await load({
      ADOPTION_MAX_BYTES: '4194304',
      WEBSOCKET_MAX_PAYLOAD_BYTES: '4194304',
    });
    expect(env).toBeNull();
  });

  it('accepts a socket limit that holds the adoption limit plus headroom', async () => {
    const { env } = await load({
      ADOPTION_MAX_BYTES: '4194304',
      WEBSOCKET_MAX_PAYLOAD_BYTES: String(4194304 + 65536),
    });
    expect(env).not.toBeNull();
  });
});
