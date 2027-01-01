import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const NAMES = [
  'E2EE_ENTRY_MAX_BYTES',
  'E2EE_DOCUMENT_MAX_BYTES',
  'WEBSOCKET_MAX_PAYLOAD_BYTES',
  'ADOPTION_MAX_BYTES',
];

/** The loaded settings, or null when the server refuses to start. */
async function load(values: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('EXIT');
  }) as never);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    return (await import('../env.js')).env;
  } catch (error) {
    if (error instanceof Error && error.message === 'EXIT') return null;
    throw error;
  }
}

describe('limits of envelope documents', () => {
  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'test-secret-key-must-be-at-least-32-characters-long');
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test');
    for (const name of NAMES) vi.stubEnv(name, undefined as unknown as string);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('starts with the defaults when nothing is set', async () => {
    await expect(load({})).resolves.toMatchObject({
      E2EE_ENTRY_MAX_BYTES: 4194304,
      E2EE_DOCUMENT_MAX_BYTES: 33554432,
    });
  });

  it.each(['E2EE_ENTRY_MAX_BYTES', 'E2EE_DOCUMENT_MAX_BYTES'])(
    'stops the start for a bad %s',
    async (name) => {
      for (const value of ['', '0', '-5', 'many', '1.5']) {
        await expect(load({ [name]: value }), `${name}=${value}`).resolves.toBeNull();
      }
    }
  );

  it('needs a socket that holds the largest entry', async () => {
    const entry = { E2EE_ENTRY_MAX_BYTES: '8388608' };
    const socket = (bytes: number) => ({ ...entry, WEBSOCKET_MAX_PAYLOAD_BYTES: String(bytes) });
    await expect(load(socket(8388608 + 65535))).resolves.toBeNull();
    await expect(load(socket(8388608 + 65536))).resolves.not.toBeNull();
  });

  // A server that was valid before this setting existed
  it('takes a smaller entry limit for a smaller socket when none is set', async () => {
    const old = { ADOPTION_MAX_BYTES: '1048576', WEBSOCKET_MAX_PAYLOAD_BYTES: '2097152' };
    await expect(load(old)).resolves.toMatchObject({ E2EE_ENTRY_MAX_BYTES: 2097152 - 65536 });
    await expect(load({ ...old, E2EE_ENTRY_MAX_BYTES: '4194304' })).resolves.toBeNull();
  });

  it('needs a document limit that holds the largest entry', async () => {
    await expect(load({ E2EE_DOCUMENT_MAX_BYTES: '4194303' })).resolves.toBeNull();
    await expect(load({ E2EE_DOCUMENT_MAX_BYTES: '4194304' })).resolves.not.toBeNull();
  });
});
