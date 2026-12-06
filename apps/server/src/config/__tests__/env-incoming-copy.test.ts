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

describe('limits of incoming copies', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('uses a safe default when the variable is not set, so an existing deploy starts', async () => {
    vi.stubEnv('INCOMING_COPY_MAX_BYTES', undefined as unknown as string);
    vi.stubEnv('INCOMING_COPY_MAX_PENDING', undefined as unknown as string);

    const { env } = await load({});

    expect(env).toMatchObject({ INCOMING_COPY_MAX_BYTES: 524288, INCOMING_COPY_MAX_PENDING: 20 });
  });

  it('reads the values from the environment', async () => {
    const { env } = await load({ INCOMING_COPY_MAX_BYTES: '1000', INCOMING_COPY_MAX_PENDING: '3' });

    expect(env).toMatchObject({ INCOMING_COPY_MAX_BYTES: 1000, INCOMING_COPY_MAX_PENDING: 3 });
  });

  it.each([
    ['INCOMING_COPY_MAX_BYTES', ''],
    ['INCOMING_COPY_MAX_BYTES', '0'],
    ['INCOMING_COPY_MAX_BYTES', '-5'],
    ['INCOMING_COPY_MAX_BYTES', 'many'],
    ['INCOMING_COPY_MAX_BYTES', '1.5'],
    ['INCOMING_COPY_MAX_PENDING', ''],
    ['INCOMING_COPY_MAX_PENDING', '0'],
    ['INCOMING_COPY_MAX_PENDING', '-1'],
    ['INCOMING_COPY_MAX_PENDING', 'many'],
  ])('stops the start for %s=%j', async (name, value) => {
    const { env, exit } = await load({ [name]: value });

    expect(env).toBeNull();
    expect(exit).toHaveBeenCalledWith(1);
  });
});
