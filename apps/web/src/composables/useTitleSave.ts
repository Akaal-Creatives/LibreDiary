import { usePagesStore, useSyncStore } from '@/stores';
import { isReadOnlyRefusal } from '@/utils/readOnly';

/** How long a title waits for another edit before it is saved. */
const TITLE_SAVE_DELAY_MS = 500;

/**
 * Blur a title heading that still has the focus, so that its blur handler saves
 * the text. Call it before the view changes page or goes away: Chromium blurs a
 * focused element while it removes it, when the view already has the next page
 * id, and not every browser fires blur at all.
 */
export function blurIfFocused(element: HTMLElement | null): void {
  if (element && element === document.activeElement) element.blur();
}

/** The page a title heading shows: its `data-page-id`, not the current prop. */
export function titlePageId(heading: HTMLElement): string {
  const { pageId } = heading.dataset;
  if (!pageId) throw new Error('A title heading without a data-page-id');
  return pageId;
}

/**
 * Debounced save of a page title. The page id is kept with the title, so that a
 * title typed just before the user leaves goes to the page that was edited:
 * call flushTitle() when the view goes away or changes page.
 */
export function useTitleSave(onReadOnly: (pageId: string) => void) {
  const pagesStore = usePagesStore();
  const syncStore = useSyncStore();
  let pending: { pageId: string; title: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  /** Send the pending title now. Resolves also when the save fails. */
  async function flushTitle(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!pending) return;
    const { pageId, title } = pending;
    pending = null;

    const opId = `title-${pageId}`;
    syncStore.markSaving(opId);
    try {
      await pagesStore.updatePageData(pageId, { title });
      syncStore.markSaved(opId);
    } catch (error) {
      console.error('Failed to save title:', error);
      syncStore.markError(opId, 'Failed to save title');
      if (isReadOnlyRefusal(error)) onReadOnly(pageId);
    }
  }

  function saveTitleLater(pageId: string, title: string): void {
    // A title of another page still waits: it must not be overwritten
    if (pending && pending.pageId !== pageId) void flushTitle();
    if (timer) clearTimeout(timer);
    pending = { pageId, title };
    syncStore.startOperation(`title-${pageId}`, 'title');
    timer = setTimeout(() => void flushTitle(), TITLE_SAVE_DELAY_MS);
  }

  return { saveTitleLater, flushTitle };
}
