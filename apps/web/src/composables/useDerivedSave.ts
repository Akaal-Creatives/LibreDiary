/**
 * The saved copy of a SYNCED page. The body is the shared Yjs document, and the
 * server keeps htmlContent beside it as a copy (public pages, share links, export,
 * search). Every editor derives that copy from the document and sends it, so the
 * last one is right: it needs no revision, only the lineage of the page's history.
 *
 * A copy is sent only after the first full sync (the caller queues nothing before),
 * and only while the provider is synced: a copy made while the connection is down
 * waits for `allowSend`.
 */
import { usePagesStore } from '@/stores';
import { useUploadsStore } from '@/stores/uploads';
import { queueBodySave } from '@/services/page-body';
import { isNotSyncedRefusal, isReadOnlyRefusal } from '@/utils/readOnly';

const SEND_DELAY_MS = 2000;

interface DerivedCopy {
  pageId: string;
  lineage: string;
  html: string;
  /** The provider was synced when the text was made. */
  sendable: boolean;
}

export interface DerivedSaveActions {
  /** The server says the member can no longer edit the page. */
  readOnly: (pageId: string) => void;
  /** The server says the page is not SYNCED under this lineage: fetch its state again. */
  notSynced: (pageId: string) => void;
}

export function useDerivedSave(actions: DerivedSaveActions) {
  const pagesStore = usePagesStore();
  let pending: DerivedCopy | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule() {
    clearTimer();
    timer = setTimeout(() => void flush(), SEND_DELAY_MS);
  }

  /** Keep the newest copy; send it soon if the provider is synced. */
  function queue(pageId: string, lineage: string, html: string, synced: boolean) {
    pending = { pageId, lineage, html, sendable: synced };
    if (synced) schedule();
  }

  /** The provider is synced again: a copy made meanwhile can go. */
  function allowSend() {
    if (!pending) return;
    pending.sendable = true;
    schedule();
  }

  /** Forget the pending copy: it is readable text, and the keys went. */
  function drop() {
    clearTimer();
    pending = null;
  }

  /** Send the pending copy now. A failure that may pass keeps it for the next edit. */
  async function flush(): Promise<void> {
    clearTimer();
    const copy = pending;
    if (!copy?.sendable) return;
    pending = null;
    try {
      await queueBodySave(copy.pageId, () =>
        pagesStore.updatePageData(copy.pageId, {
          htmlContent: copy.html,
          derived: true,
          yjsLineage: copy.lineage,
        })
      );
      useUploadsStore()
        .savedInPage(copy.html)
        .catch((error: unknown) => console.error('Failed to clear the uploaded images:', error));
    } catch (error) {
      if (isReadOnlyRefusal(error)) return actions.readOnly(copy.pageId);
      if (isNotSyncedRefusal(error)) return actions.notSynced(copy.pageId);
      console.warn('Failed to save the copy of a live page:', error);
      // A newer copy replaces it; otherwise it goes with the next flush
      if (!pending) pending = copy;
    }
  }

  return { queue, allowSend, flush, drop };
}
