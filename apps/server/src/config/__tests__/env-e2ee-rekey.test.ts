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

describe('limit of recovery attempts', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('defaults to 5 attempts in 900 seconds', async () => {
    vi.stubEnv('RATE_LIMIT_E2EE_REKEY_ATTEMPTS', undefined as unknown as string);
    vi.stubEnv('RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS', undefined as unknown as string);

    const { env } = await load({});

    expect(env).toMatchObject({
      RATE_LIMIT_E2EE_REKEY_ATTEMPTS: 5,
      RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS: 900,
    });
  });

  it('reads the values from the environment', async () => {
    const { env } = await load({
      RATE_LIMIT_E2EE_REKEY_ATTEMPTS: '3',
      RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS: '60',
    });

    expect(env).toMatchObject({
      RATE_LIMIT_E2EE_REKEY_ATTEMPTS: 3,
      RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS: 60,
    });
  });

  describe.each(['RATE_LIMIT_E2EE_REKEY_ATTEMPTS', 'RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS'])(
    '%s',
    (name) => {
      it.each(['', '0', '-5', '1.5', 'five'])('stops the start for %j', async (value) => {
        const { env, exit } = await load({ [name]: value });

        expect(env).toBeNull();
        expect(exit).toHaveBeenCalledWith(1);
      });
    }
  );
});
