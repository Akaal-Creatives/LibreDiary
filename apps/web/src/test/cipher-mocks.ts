import type * as Cipher from '@/composables/useWorkspaceCipher';
import type { WorkspaceKeyState } from '@/composables/useWorkspaceCipher';

/**
 * useWorkspaceCipher for a workspace in the state that `read` gives, for tests that look at
 * something else. There is one key, and the server takes everything. For vi.mock():
 * `async (original) => (await import('@/test/cipher-mocks')).cipherMocks(original, () => state)`
 */
export async function cipherMocks(original: () => Promise<unknown>, read: () => WorkspaceKeyState) {
  const real = (await original()) as typeof Cipher;
  const keyNow = (state: WorkspaceKeyState) =>
    state.kind === 'key' ? { key: state.key, keyEpoch: state.keyEpoch } : null;
  return {
    ...real,
    currentWorkspaceKey: async () => read(),
    workspaceKeyState: async () => read(),
    workspaceKey: async () => keyNow(read()),
    workspaceKeyOf: async (_orgId, keyEpoch) => {
      const key = keyNow(read());
      return key?.keyEpoch === keyEpoch ? key : null;
    },
    isPlainWorkspace: () => read().kind === 'plain',
    sealAndSend: async (_orgId, seal, send) => {
      const key = keyNow(read());
      if (!key) throw new real.WorkspaceLockedError();
      return send(await seal(key));
    },
  } satisfies typeof Cipher;
}
