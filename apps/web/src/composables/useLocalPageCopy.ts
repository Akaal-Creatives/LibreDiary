import type * as Y from 'yjs';
import { useAuthStore, useOfflineStore } from '@/stores';
import { openCachedDoc } from '@/services/offline-cache';
import type { LocalDocPersistence } from '@/services/local-ydoc';
import { workspaceCipher } from './useWorkspaceCipher';

/** The local copy of a page or canvas, for useCollaboration's `openLocal`. */
export function useLocalPageCopy() {
  const authStore = useAuthStore();

  /**
   * Open the local copy of the document (offline editing). An encrypted
   * workspace keeps its copy encrypted with the workspace key (decision D1), so
   * it has no local copy while it is locked.
   */
  async function openLocalCopy(doc: Y.Doc, docName: string): Promise<LocalDocPersistence | null> {
    const userId = authStore.user?.id;
    const org = authStore.currentOrganization;
    // The name of a live page ends with its Yjs history: the copy belongs to that history
    const [orgId, pageId, lineage] = docName.split('/');
    if (!userId || !orgId || !pageId || org?.id !== orgId) return null;

    // D1: an encrypted workspace keeps no local copy while it is locked.
    const cipher = org.isEncrypted ? await workspaceCipher(orgId) : null;
    if (org.isEncrypted && !cipher) return null;
    const copy = await openCachedDoc(doc, {
      userId,
      orgId,
      pageId,
      cipher,
      lineage: lineage ?? null,
    });
    return useOfflineStore().refreshAfterClose(copy);
  }

  return { openLocalCopy };
}
