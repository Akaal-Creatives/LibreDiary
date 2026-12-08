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

describe('lifetime of signed upload URLs', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('defaults to one hour when the variable is not set', async () => {
    vi.stubEnv('UPLOAD_URL_TTL_SECONDS', undefined as unknown as string);

    const { env } = await load({});

    expect(env).toMatchObject({ UPLOAD_URL_TTL_SECONDS: 3600 });
  });

  it('reads the value from the environment', async () => {
    const { env } = await load({ UPLOAD_URL_TTL_SECONDS: '600' });

    expect(env).toMatchObject({ UPLOAD_URL_TTL_SECONDS: 600 });
  });

  it.each(['', '0', '-60', '1.5', 'an hour'])(
    'stops the start for UPLOAD_URL_TTL_SECONDS=%j',
    async (value) => {
      const { env, exit } = await load({ UPLOAD_URL_TTL_SECONDS: value });

      expect(env).toBeNull();
      expect(exit).toHaveBeenCalledWith(1);
    }
  );
});
