import type * as Y from 'yjs';
import { useAuthStore } from '@/stores';
import { markCopyLocalOnly } from '@/services/offline-cache';
import { readLocalCopy, removeLocalCopy } from '@/services/local-ydoc';
import { workspaceCipher } from './useWorkspaceCipher';

/**
 * The device copy of a page from before it was live, under the name without a history.
 * It shares no history with the live document, so it is only read on a detached document,
 * and removed only when its content is proven to be in the page.
 */
export function useDeviceCopy() {
  const authStore = useAuthStore();

  async function target(pageId: string) {
    const userId = authStore.user?.id;
    const org = authStore.currentOrganization;
    if (!userId || !org) return null;
    const cipher = org.isEncrypted ? await workspaceCipher(org.id) : null;
    // A locked workspace keeps no local copy: there is nothing to read
    if (org.isEncrypted && !cipher) return null;
    return { userId, orgId: org.id, pageId, cipher, lineage: null };
  }

  /** The copy on a detached document, or null. The caller destroys the document. */
  async function readOld(pageId: string): Promise<Y.Doc | null> {
    const found = await target(pageId);
    return found ? readLocalCopy(found) : null;
  }

  /** Delete the copy. It is only called for a copy whose content is in the page. */
  async function removeOld(pageId: string): Promise<boolean> {
    const found = await target(pageId);
    if (!found) return false;
    return removeLocalCopy({ ...found, encrypted: !!found.cipher });
  }

  /** The copy that the page loaded holds text the page lacks: keep it from the cache limit. */
  async function markHolding(pageId: string, holding: boolean): Promise<void> {
    const found = await target(pageId);
    if (found) await markCopyLocalOnly(found.userId, found.orgId, pageId, null, holding);
  }

  return { readOld, removeOld, markHolding };
}
