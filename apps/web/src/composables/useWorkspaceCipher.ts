import type { Organization } from '@librediary/shared';
import { useAuthStore } from '@/stores/auth';
import { UnreadableEntryError, type EntryCipher } from '@/services/entry-cipher';
import type { DocCipher } from '@/services/local-ydoc';
import { assertNotZeroed, useEncryption } from './useEncryption';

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
  const key = await encryption.getWorkspaceKey(orgId);
  // Locked during the wait: the array holds zeroes now
  return encryption.isUnlocked.value ? key : null;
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

/** @throws WorkspaceLockedError */
async function presentKey(orgId: string): Promise<Uint8Array> {
  const key = await workspaceRawKey(orgId);
  if (!key) throw new WorkspaceLockedError();
  return key;
}

/**
 * The cipher for an encrypted workspace's local copies, or null while it is locked. A page can
 * stay open for days, so each use takes the key that the workspace has then.
 */
export async function workspaceCipher(orgId: string): Promise<DocCipher | null> {
  if (!(await workspaceRawKey(orgId))) return null;
  const encryption = useEncryption();
  return {
    encrypt: async (data) => encryption.encryptBinary(data, await presentKey(orgId)),
    decrypt: async (data) => encryption.decryptBinary(data, await presentKey(orgId)),
  };
}

/**
 * The cipher for the entries of an encrypted page that syncs (content format 2), or null while
 * the workspace is locked. As in workspaceCipher(), each use takes the present key.
 */
export async function workspaceEntryCipher(orgId: string): Promise<EntryCipher | null> {
  if (!(await workspaceRawKey(orgId))) return null;
  // Loaded before the key is read, so that no wait lies between the key and its use
  const e2ee = await import('@librediary/shared/crypto');
  return {
    async seal(kind, bytes) {
      const key = await presentKey(orgId);
      // sealSyncEntry copies the key before its first wait, so it never seals with zeroes
      assertNotZeroed(key);
      const entry = await e2ee.sealSyncEntry(key, orgId, kind, bytes);
      assertNotZeroed(key);
      return entry;
    },
    async open(entry) {
      const key = await presentKey(orgId);
      try {
        const opened = await e2ee.openSyncEntry(key, orgId, entry);
        // Locked during the wait: the text must not reach a page any more
        assertNotZeroed(key);
        return opened;
      } catch (error) {
        throw error instanceof e2ee.SyncEntryError ? new UnreadableEntryError(error) : error;
      }
    },
  };
}
