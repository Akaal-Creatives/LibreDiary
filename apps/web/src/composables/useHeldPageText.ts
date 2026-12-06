import { ref } from 'vue';
import type * as Y from 'yjs';
import { useAuthStore } from '@/stores';
import {
  listPageDrafts,
  removePageDraft,
  writePageDraft,
  type DraftTarget,
} from '@/services/page-body';
import { heldDocText, htmlText } from '@/utils/heldText';
import { workspaceCipher } from './useWorkspaceCipher';

export interface HeldText {
  /** A draft id, or null for the device copy. */
  draftId: string | null;
  text: string;
}

/** Where this member's drafts of a page are kept. Null while nobody is signed in to a workspace. */
export function heldDraftTarget(pageId: string): DraftTarget | null {
  const authStore = useAuthStore();
  const userId = authStore.user?.id;
  const orgId = authStore.currentOrganizationId;
  if (!userId || !orgId) return null;
  const encrypted = !!authStore.currentOrganization?.isEncrypted;
  return { userId, orgId, pageId, encrypted, cipher: () => workspaceCipher(orgId) };
}

const warn = (error: unknown) => console.warn('Failed to use the unsaved text of a page:', error);

/** The text of a page that exists only on this device (see utils/heldText.ts). */
export function useHeldPageText() {
  const held = ref<HeldText[]>([]);
  let shownPageId: string | null = null;
  // The unsent text of this view, by draft id: the device may fail to store it
  const unsent = new Map<string, { pageId: string; html: string }>();

  async function draftsOf(pageId: string) {
    const target = heldDraftTarget(pageId);
    const drafts = target ? await listPageDrafts(target).catch((error) => (warn(error), [])) : [];
    const stored = new Set(drafts.map((draft) => draft.id));
    for (const [id, edit] of unsent) {
      if (edit.pageId === pageId && !stored.has(id)) drafts.push({ id, html: edit.html });
    }
    return drafts;
  }

  /** `savedHtml` null: the server could not be asked. */
  async function showHeld(pageId: string, doc: Y.Doc | null, savedHtml: string | null) {
    shownPageId = pageId;
    const found: HeldText[] = [];
    const copy = doc ? heldDocText(doc, savedHtml) : null;
    if (copy) found.push({ draftId: null, text: copy });
    const target = heldDraftTarget(pageId);
    for (const draft of await draftsOf(pageId)) {
      if (draft.html !== savedHtml) {
        found.push({ draftId: draft.id, text: htmlText(draft.html) });
      } else if (target) {
        // The server has it: left here, it would look unsent after a later edit
        removePageDraft(target, draft.id, draft.html).catch(warn);
      }
    }
    if (shownPageId === pageId) held.value = found;
  }

  function clearHeld() {
    shownPageId = null;
    held.value = [];
  }

  /** Hide an entry. A draft is deleted; the device copy stays on the device. */
  function dismissHeld(entry: HeldText) {
    held.value = held.value.filter((other) => other !== entry);
    if (entry.draftId) unsent.delete(entry.draftId);
    const target = shownPageId ? heldDraftTarget(shownPageId) : null;
    if (target && entry.draftId) removePageDraft(target, entry.draftId).catch(warn);
  }

  /**
   * Keep `html` on this device until the returned function says the server has
   * it. The target is read now: the user may change workspace meanwhile.
   * `revision` is the contentRevision the text started from.
   */
  function keepDraft(pageId: string, draftId: string, html: string, revision: number): () => void {
    const target = heldDraftTarget(pageId);
    if (!target) return () => undefined;
    unsent.set(draftId, { pageId, html });
    writePageDraft(target, draftId, html, revision).catch(warn);
    return () => {
      if (unsent.get(draftId)?.html === html) unsent.delete(draftId);
      removePageDraft(target, draftId, html).catch(warn);
    };
  }

  return { held, showHeld, clearHeld, dismissHeld, keepDraft };
}
