import { useAuthStore } from '@/stores';
import type { DocCipher } from '@/services/local-ydoc';
import { workspaceCipher } from './useWorkspaceCipher';

export interface LocalCopyOwner {
  userId: string;
  orgId: string;
  /** The cipher of an encrypted workspace, or null for a plain one. */
  cipher: DocCipher | null;
}

/**
 * The member and the workspace whose local copies may be read and written now. Null when no
 * one is signed in, or when an encrypted workspace is locked: a locked workspace keeps no
 * local copy, so there is nothing to read or write.
 */
export async function localCopyOwner(): Promise<LocalCopyOwner | null> {
  const authStore = useAuthStore();
  const userId = authStore.user?.id;
  const org = authStore.currentOrganization;
  if (!userId || !org) return null;
  if (!org.isEncrypted) return { userId, orgId: org.id, cipher: null };
  const cipher = await workspaceCipher(org.id);
  return cipher ? { userId, orgId: org.id, cipher } : null;
}
