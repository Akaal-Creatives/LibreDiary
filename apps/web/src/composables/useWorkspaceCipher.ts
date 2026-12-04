import { useAuthStore } from '@/stores/auth';
import type { DocCipher } from '@/services/local-ydoc';
import { useEncryption } from './useEncryption';

/** Content would leave the device unencrypted: the encrypted workspace is locked. */
export class WorkspaceLockedError extends Error {
  constructor() {
    super('The encrypted workspace is locked');
    this.name = 'WorkspaceLockedError';
  }
}

export type WorkspaceKeyState =
  { kind: 'plain' } | { kind: 'locked' } | { kind: 'key'; key: Uint8Array };

/**
 * Whether the current workspace is encrypted and, if so, whether this tab holds
 * its key. Only a loaded workspace of a signed-in user can be 'plain': after an
 * expired session nothing says so, and the answer is 'locked'.
 */
export async function currentWorkspaceKey(): Promise<WorkspaceKeyState> {
  const authStore = useAuthStore();
  const org = authStore.currentOrganization;
  if (!authStore.user || !org) return { kind: 'locked' };
  if (org.isEncrypted === false) return { kind: 'plain' };

  const encryption = useEncryption();
  if (!encryption.isUnlocked.value) return { kind: 'locked' };

  const key = await encryption.getWorkspaceKey(org.id);
  return key ? { kind: 'key', key } : { kind: 'locked' };
}

/** The cipher for an encrypted workspace's local copies, or null while it is locked. */
export async function workspaceCipher(orgId: string): Promise<DocCipher | null> {
  const encryption = useEncryption();
  if (!encryption.isUnlocked.value) return null;
  const key = await encryption.getWorkspaceKey(orgId);
  if (!key) return null;
  return {
    encrypt: (data) => encryption.encryptBinary(data, key),
    decrypt: (data) => encryption.decryptBinary(data, key),
  };
}
