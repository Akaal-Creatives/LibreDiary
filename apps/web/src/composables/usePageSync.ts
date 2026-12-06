/**
 * Whether the page that is shown may sync, from its fetched state, and what to
 * do when the server's gate says otherwise. A page that was not fetched from
 * the server (loading, offline) never syncs.
 */
import { computed, shallowRef } from 'vue';
import type { Page } from '@librediary/shared';

export interface PageSyncActions {
  /** Fetch the page and its state again. */
  reload: () => void;
  /** A new fetch did not help: this version of the app cannot sync the page. */
  outdated: () => void;
}

export function usePageSync(shownPageId: () => string, actions: PageSyncActions) {
  const target = shallowRef<{ pageId: string; lineage: string } | null>(null);
  let fetchedAgain = false;

  /** For useCollaboration's `syncLineage`. */
  const lineage = computed(() =>
    target.value?.pageId === shownPageId() ? target.value.lineage : null
  );

  function apply(page: Pick<Page, 'syncState' | 'yjsLineage'>, pageId: string): void {
    target.value =
      page.syncState === 'SYNCED' && page.yjsLineage ? { pageId, lineage: page.yjsLineage } : null;
  }

  /** Stop syncing until the page is fetched again. */
  function clear(): void {
    target.value = null;
  }

  /** The server refused the document: fetch once for this visit. */
  function refused(): void {
    clear();
    if (fetchedAgain) return actions.outdated();
    fetchedAgain = true;
    actions.reload();
  }

  function closedByServer(): void {
    clear();
    actions.reload();
  }

  /** A sync worked, or another page is shown: the next refusal may fetch again. */
  function forgetRefusal(): void {
    fetchedAgain = false;
  }

  return { lineage, apply, clear, refused, closedByServer, forgetRefusal };
}
