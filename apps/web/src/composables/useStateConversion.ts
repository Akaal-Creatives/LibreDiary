/**
 * First open of a page whose text exists only as Yjs state (a duplicate, a
 * template or an import): make the saved text from the state and store it. The
 * server stores it only while the page has no saved text, and the state itself
 * stays as it is.
 */
import { ref } from 'vue';
import type { Schema } from '@tiptap/pm/model';
import { useAuthStore } from '@/stores/auth';
import { usePagesStore } from '@/stores';
import { ApiError } from '@/services/api';
import { pagesService } from '@/services/pages.service';
import { queueBodySave } from '@/services/page-body';
import { yjsStateToHtml } from '@/services/yjs-to-html';
import { formatRefusal, readableState } from '@/services/format-refusal';
import { isStaleBodyRefusal } from '@/utils/readOnly';
import { useToast } from './useToast';
import { currentWorkspaceKey } from './useWorkspaceCipher';

/** `reload`: the page now has saved text. `kept`: it stays as it was. */
export type ConversionResult = 'reload' | 'kept';

const fromBase64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

const savedByAnother = (error: unknown) =>
  isStaleBodyRefusal(error) || (error instanceof ApiError && error.code === 'PAGE_HAS_SAVED_TEXT');

export function useStateConversion() {
  const authStore = useAuthStore();
  const pagesStore = usePagesStore();
  const converting = ref(false);

  async function save(pageId: string, schema: Schema): Promise<ConversionResult> {
    const orgId = authStore.currentOrganizationId;
    // A locked workspace could not encrypt the text
    if (!orgId || !navigator.onLine || (await currentWorkspaceKey()).kind === 'locked') {
      return 'kept';
    }
    const answer = await pagesService.getYjsState(orgId, pageId);
    const { contentRevision } = answer;
    const html = yjsStateToHtml(fromBase64(readableState(answer)), schema);
    // The user changed workspace meanwhile: the key would be the wrong one
    if (html === null || authStore.currentOrganizationId !== orgId) return 'kept';
    await queueBodySave(pageId, () =>
      pagesStore.updatePageData(pageId, {
        htmlContent: html,
        expectedRevision: contentRevision,
        fromYjs: true,
      })
    );
    return 'reload';
  }

  /** One attempt. A failure leaves the page read-only until it is opened again. */
  async function convert(pageId: string, schema: Schema): Promise<ConversionResult> {
    converting.value = true;
    try {
      return await save(pageId, schema);
    } catch (error) {
      if (savedByAnother(error)) return 'reload';
      const refusal = formatRefusal(error);
      if (refusal) useToast().info(refusal);
      console.warn('Failed to make the saved text of a page from its state:', error);
      return 'kept';
    } finally {
      converting.value = false;
    }
  }

  return { converting, convert };
}
