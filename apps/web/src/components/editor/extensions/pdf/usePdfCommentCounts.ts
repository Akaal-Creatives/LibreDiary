import { ref, watch } from 'vue';
import type { Ref } from 'vue';
import { commentsService } from '@/services/comments.service';
import { usePagePanels } from '@/composables/usePagePanels';

/**
 * Comment counts for each page of the PDF in a block. Null when the block
 * cannot have page comments: no page, no organisation or no file.
 * Reloads after any comment change in the comments panel.
 */
export function usePdfCommentCounts(options: {
  pageId: string | null;
  orgId: Ref<string | null>;
  fileId: Ref<string | null>;
}): Ref<ReadonlyMap<number, number> | null> {
  const { pageId, orgId, fileId } = options;
  const counts = ref<ReadonlyMap<number, number> | null>(null);
  const { commentsVersion } = usePagePanels();
  let generation = 0;

  async function load() {
    const myGeneration = ++generation;
    const org = orgId.value;
    const file = fileId.value;
    if (!pageId || !org || !file) {
      counts.value = null;
      return;
    }
    counts.value ??= new Map();
    try {
      const list = await commentsService.getPdfCommentCounts(org, pageId, file);
      if (myGeneration !== generation) return;
      counts.value = new Map(list.map((c) => [c.pdfPage, c.count]));
    } catch (error) {
      if (myGeneration !== generation) return;
      // The badges are a hint; the comments panel still loads the comments
      console.warn('[pdf-block] page comment counts did not load:', error);
      counts.value = new Map();
    }
  }

  watch([orgId, fileId, commentsVersion], load, { immediate: true });
  return counts;
}
