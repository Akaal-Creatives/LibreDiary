import type { DocCipher } from '@/services/local-ydoc';
import { useEncryption } from './useEncryption';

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
