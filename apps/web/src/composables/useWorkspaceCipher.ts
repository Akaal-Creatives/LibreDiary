import type { Organization } from '@librediary/shared';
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

/** The key of a workspace that this tab can open now, or null. */
export async function workspaceRawKey(orgId: string): Promise<Uint8Array | null> {
  const encryption = useEncryption();
  if (!encryption.isUnlocked.value) return null;
  return encryption.getWorkspaceKey(orgId);
}

async function keyStateOf(org: Organization | undefined): Promise<WorkspaceKeyState> {
  if (!useAuthStore().user || !org) return { kind: 'locked' };
  if (org.isEncrypted === false) return { kind: 'plain' };
  const key = await workspaceRawKey(org.id);
  return key ? { kind: 'key', key } : { kind: 'locked' };
}

const organizationById = (orgId: string | null) =>
  useAuthStore().organizations.find(({ id }) => id === orgId);

/**
 * Whether a workspace is encrypted and, if so, whether this tab holds its key.
 * Only a loaded workspace of a signed-in user can be 'plain': after an expired
 * session nothing says so, and the answer is 'locked'.
 */
export async function workspaceKeyState(orgId: string): Promise<WorkspaceKeyState> {
  return keyStateOf(organizationById(orgId));
}

/** workspaceKeyState() of the workspace that is open now. */
export async function currentWorkspaceKey(): Promise<WorkspaceKeyState> {
  return keyStateOf(useAuthStore().currentOrganization);
}

/** True only for a workspace that is loaded and not encrypted. */
export function isPlainWorkspace(orgId: string | null): boolean {
  return !!useAuthStore().user && organizationById(orgId)?.isEncrypted === false;
}

/**
 * False only when no file of the workspace can be ciphertext. Files stay encrypted after
 * encryption is turned off, and the server keeps the keys for them: `hasFileKeys` says so.
 */
export function mayHoldSealedFiles(orgId: string | null): boolean {
  return !isPlainWorkspace(orgId) || organizationById(orgId)?.hasFileKeys === true;
}

/**
 * The cipher for an encrypted workspace's local copies, or null while it is locked. A page can
 * stay open for days, so each use takes the key that the workspace has then.
 */
export async function workspaceCipher(orgId: string): Promise<DocCipher | null> {
  if (!(await workspaceRawKey(orgId))) return null;
  const encryption = useEncryption();
  const presentKey = async () => {
    const key = await workspaceRawKey(orgId);
    if (!key) throw new WorkspaceLockedError();
    return key;
  };
  return {
    encrypt: async (data) => encryption.encryptBinary(data, await presentKey()),
    decrypt: async (data) => encryption.decryptBinary(data, await presentKey()),
  };
}
