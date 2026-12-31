import { readFileSync } from 'node:fs';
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

const DEFAULTS = {
  RATE_LIMIT_REQUESTS: 600,
  RATE_LIMIT_WINDOW: 60,
  RATE_LIMIT_DISABLED_REQUESTS: 10_000,
  RATE_LIMIT_DISABLED_WINDOW: 60,
  RATE_LIMIT_AUTH_ATTEMPTS: 10,
  RATE_LIMIT_AUTH_DECAY_SECONDS: 300,
  RATE_LIMIT_OAUTH_ATTEMPTS: 20,
  RATE_LIMIT_OAUTH_DECAY_SECONDS: 300,
  RATE_LIMIT_SETUP_ATTEMPTS: 5,
  RATE_LIMIT_SETUP_DECAY_SECONDS: 60,
  RATE_LIMIT_E2EE_OTP_ATTEMPTS: 5,
  RATE_LIMIT_E2EE_OTP_DECAY_SECONDS: 300,
  RATE_LIMIT_E2EE_REKEY_ATTEMPTS: 5,
  RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS: 900,
};
const NAMES = Object.keys(DEFAULTS);

describe('rate limits from the environment', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
    for (const name of NAMES) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('has a default for every limit', async () => {
    const { env } = await load({});

    expect(env).toMatchObject(DEFAULTS);
  });

  it('reads the values from the environment', async () => {
    const { env } = await load(Object.fromEntries(NAMES.map((name, i) => [name, `${i + 1}`])));

    expect(env).toMatchObject(Object.fromEntries(NAMES.map((name, i) => [name, i + 1])));
  });

  describe.each(NAMES)('%s', (name) => {
    it.each(['', '0', '-5', '1.5', 'five'])('stops the start for %j', async (value) => {
      const { env, exit } = await load({ [name]: value });

      expect(env).toBeNull();
      expect(exit).toHaveBeenCalledWith(1);
    });
  });

  it.each(['.env.example', 'apps/server/.env.example', 'tooling/docker/.env.example'])(
    '%s names every limit with its default',
    (path) => {
      const example = readFileSync(new URL(`../../../../../${path}`, import.meta.url), 'utf8');

      for (const [name, value] of Object.entries(DEFAULTS)) {
        expect(example).toMatch(new RegExp(`^${name}=${value}$`, 'm'));
      }
    }
  );
});
