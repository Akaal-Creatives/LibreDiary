import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

async function load(values: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value as string);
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

describe('settings of live adoption', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is off by default, so an existing deploy changes no page', async () => {
    const { env } = await load({
      LIVE_ADOPTION_ENABLED: undefined,
      ADOPTION_MAX_BYTES: undefined,
    });

    expect(env).toMatchObject({ LIVE_ADOPTION_ENABLED: false, ADOPTION_MAX_BYTES: 4194304 });
  });

  it('is on only for the word true', async () => {
    const { env } = await load({ LIVE_ADOPTION_ENABLED: 'true', ADOPTION_MAX_BYTES: '1000' });

    expect(env).toMatchObject({ LIVE_ADOPTION_ENABLED: true, ADOPTION_MAX_BYTES: 1000 });
  });

  it('keeps the upgrade of encrypted workspaces off unless it is turned on', async () => {
    const off = await load({ E2EE_UPGRADE_ENABLED: undefined });
    expect(off.env).toMatchObject({ E2EE_UPGRADE_ENABLED: false });
    const on = await load({ E2EE_UPGRADE_ENABLED: 'true' });
    expect(on.env).toMatchObject({ E2EE_UPGRADE_ENABLED: true });
  });

  it.each([
    ['E2EE_UPGRADE_ENABLED', ''],
    ['E2EE_UPGRADE_ENABLED', '1'],
    ['LIVE_ADOPTION_ENABLED', ''],
    ['LIVE_ADOPTION_ENABLED', 'yes'],
    ['LIVE_ADOPTION_ENABLED', '1'],
    ['LIVE_ADOPTION_ENABLED', 'TRUE'],
    ['ADOPTION_MAX_BYTES', ''],
    ['ADOPTION_MAX_BYTES', '0'],
    ['ADOPTION_MAX_BYTES', '-1'],
    ['ADOPTION_MAX_BYTES', 'big'],
    ['ADOPTION_MAX_BYTES', '2.5'],
  ])('stops the start for %s=%j, and never falls back to on', async (name, value) => {
    const { env, exit } = await load({ [name]: value });

    expect(env).toBeNull();
    expect(exit).toHaveBeenCalledWith(1);
  });
});
