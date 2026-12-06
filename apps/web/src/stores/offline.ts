import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { useAuthStore } from './auth';
import { useToast } from '@/composables/useToast';
import { i18n } from '@/i18n';
import { getWebSocketUrl, getWsToken } from '@/composables/useCollaboration';
import { workspaceCipher } from '@/composables/useWorkspaceCipher';
import { pagesService } from '@/services/pages.service';
import {
  deleteLocalDoc,
  isLocalDocOpen,
  openLocalDoc,
  type LocalDocPersistence,
} from '@/services/local-ydoc';
import { localWriteAllowed, localWriteEpoch, type CachedPageRecord } from '@/services/local-db';
import {
  enforceCacheLimit,
  listCachedPages,
  loadOfflineSettings,
  setAutoSync,
  setCacheLimit,
  setPageKept,
  totalBytes,
  type OfflineSettings,
} from '@/services/offline-cache';

/** How long a download may wait for the server sync. */
const DOWNLOAD_TIMEOUT_MS = 20_000;

/** Size of an empty Yjs document: a copy this small has no content. */
const EMPTY_DOC_BYTES = 2;

/** A page cannot be downloaded now: no network, or the workspace is locked. */
export class KeepOfflineError extends Error {
  constructor(readonly reason: 'offline' | 'locked') {
    super(`The page cannot be downloaded: ${reason}`);
    this.name = 'KeepOfflineError';
  }
}

/**
 * The document name of a page on the server.
 * @throws when the page does not sync: no provider may be opened for it
 */
async function syncDocName(orgId: string, pageId: string): Promise<string> {
  const { page } = await pagesService.getPage(orgId, pageId, { fresh: true });
  if (page.syncState !== 'SYNCED' || !page.yjsLineage) {
    throw new Error(`Page ${pageId} does not sync`);
  }
  return `${orgId}/${pageId}/${page.yjsLineage}`;
}

/** Connect to the server once, wait for the first full sync, then disconnect. */
function syncFromServer(doc: Y.Doc, docName: string): Promise<void> {
  // The route of the socket has no lineage
  const path = docName.split('/', 2).join('/');
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      provider.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new Error(`Download of ${docName} timed out`)),
      DOWNLOAD_TIMEOUT_MS
    );
    const provider = new HocuspocusProvider({
      url: getWebSocketUrl(path),
      name: docName,
      document: doc,
      token: async () => (await getWsToken()) ?? '',
      onSynced: ({ state }) => {
        if (state) finish();
      },
      onAuthenticationFailed: ({ reason }) => finish(new Error(reason || 'Authentication failed')),
    });
  });
}

export const useOfflineStore = defineStore('offline', () => {
  const settings = ref<OfflineSettings>(loadOfflineSettings());
  /** Cache records of the signed-in user, all workspaces. */
  const records = ref<CachedPageRecord[]>([]);
  let syncing = false;
  /** keptOverLimit at the last refresh(), so that each crossing warns once. */
  let warnedOverLimit = false;

  const usedBytes = computed(() => totalBytes(records.value));
  const keptBytes = computed(() => totalBytes(records.value.filter((r) => r.kept)));

  /** Kept pages grew past the limit. They are never deleted: only warn. */
  const keptOverLimit = computed(() => keptBytes.value > settings.value.cacheLimitBytes);

  const keptPageIds = computed(() => {
    const orgId = useAuthStore().currentOrganizationId;
    return new Set(records.value.filter((r) => r.kept && r.orgId === orgId).map((r) => r.pageId));
  });

  function currentUserId(): string {
    const userId = useAuthStore().user?.id;
    if (!userId) throw new Error('Not signed in');
    return userId;
  }

  async function refresh(): Promise<void> {
    const userId = useAuthStore().user?.id;
    records.value = userId ? await listCachedPages(userId) : [];
    if (keptOverLimit.value && !warnedOverLimit) {
      useToast().warning(i18n.global.t('offline.keptOverLimitToast'));
    }
    warnedOverLimit = keptOverLimit.value;
  }

  /** Closing a page's copy records its new size: read the records again then. */
  function refreshAfterClose(copy: LocalDocPersistence): LocalDocPersistence {
    return {
      key: copy.key,
      stop: () => copy.stop(),
      destroy: async () => {
        await copy.destroy();
        await refresh().catch((error: unknown) => {
          console.warn('Failed to read the offline pages:', error);
        });
      },
    };
  }

  /**
   * Fetch the page from the server into its local copy, without an editor.
   * @throws KeepOfflineError when offline or when the workspace is locked
   */
  async function downloadPage(pageId: string, epoch = localWriteEpoch()): Promise<void> {
    const authStore = useAuthStore();
    const userId = currentUserId();
    const org = authStore.currentOrganization;
    if (!org) throw new Error('No organization selected');
    if (!navigator.onLine) throw new KeepOfflineError('offline');
    // An open editor already keeps this copy up to date.
    if (isLocalDocOpen(org.id, pageId)) return;

    const cipher = org.isEncrypted ? await workspaceCipher(org.id) : null;
    if (org.isEncrypted && !cipher) throw new KeepOfflineError('locked');

    // Before the local copy is touched: a page that does not sync changes nothing
    const docName = await syncDocName(org.id, pageId);
    // The copy of this history only: a copy of another history is never merged into it
    const lineage = docName.split('/')[2] ?? null;

    // Signed out (local data wiped) since the caller started: keep nothing.
    if (!localWriteAllowed(epoch)) return;
    const doc = new Y.Doc();
    // Read now: `records` may not be loaded, and a copy must never be taken as new
    const hadCopy = (await listCachedPages(userId, org.id)).some(
      (r) => r.pageId === pageId && (r.lineage ?? null) === lineage
    );
    let persistence: LocalDocPersistence | null = null;
    try {
      // No limit check here: the caller applies it once the page is kept, so a
      // page being kept is not evicted before it is marked.
      persistence = await openLocalDoc(doc, { userId, orgId: org.id, pageId, cipher, lineage });
      await syncFromServer(doc, docName);
    } catch (error) {
      await persistence?.destroy();
      persistence = null;
      // A new copy that never synced is empty: do not leave it looking cached.
      if (!hadCopy) {
        await deleteLocalDoc(
          userId,
          {
            orgId: org.id,
            pageId,
            encrypted: !!cipher,
            bytes: 0,
            lastOpenedAt: 0,
            kept: false,
            ...(lineage && { lineage }),
          },
          epoch
        ).catch(() => undefined);
      }
      throw error;
    } finally {
      await persistence?.destroy();
      doc.destroy();
    }
  }

  /**
   * Online: fetch the latest version first, so a kept page is never an empty
   * copy. Offline: only a copy that has content can be kept.
   */
  async function prepareKeep(orgId: string, pageId: string, epoch: number): Promise<void> {
    if (navigator.onLine) return downloadPage(pageId, epoch);
    const record = records.value.find((r) => r.orgId === orgId && r.pageId === pageId);
    if (!record || record.bytes <= EMPTY_DOC_BYTES) throw new KeepOfflineError('offline');
  }

  /**
   * Keep the page offline (downloading it first if there is no local copy),
   * or stop keeping it.
   * @throws KeepOfflineError, or OfflineCacheFullError when the kept pages would go over the limit
   */
  async function toggleKeep(pageId: string): Promise<boolean> {
    const userId = currentUserId();
    const orgId = useAuthStore().currentOrganizationId;
    if (!orgId) throw new Error('No organization selected');
    const kept = !keptPageIds.value.has(pageId);
    const epoch = localWriteEpoch();
    try {
      if (kept) await prepareKeep(orgId, pageId, epoch);
      await setPageKept(userId, orgId, pageId, kept, epoch);
    } finally {
      // Also after a refused keep: the downloaded copy is then an ordinary
      // cached page and may go over the limit.
      await enforceCacheLimit(userId, epoch).catch((error: unknown) => {
        console.warn('Failed to apply the offline cache limit:', error);
      });
      await refresh();
    }
    return kept;
  }

  /**
   * Refresh every kept page of the current workspace from the server, one at
   * a time. A page that fails is skipped; the next run tries it again.
   */
  async function syncKeptPages(): Promise<void> {
    const userId = useAuthStore().user?.id;
    if (syncing || !navigator.onLine || !userId) return;
    syncing = true;
    const epoch = localWriteEpoch();
    try {
      await refresh();
      for (const pageId of keptPageIds.value) {
        if (!localWriteAllowed(epoch)) break;
        try {
          await downloadPage(pageId, epoch);
        } catch (error) {
          console.warn(`Failed to update kept page ${pageId}:`, error);
        }
      }
      // Updated kept pages may have grown: evict other pages to fit.
      await enforceCacheLimit(userId, epoch);
      await refresh();
    } finally {
      syncing = false;
    }
  }

  /** Run syncKeptPages() when auto-sync is on. */
  function autoSync(): void {
    if (!settings.value.autoSync) return;
    syncKeptPages().catch((error: unknown) => {
      console.warn('Failed to update kept pages:', error);
    });
  }

  /** @throws OfflineCacheFullError when the kept pages take more than `bytes` */
  async function updateCacheLimit(bytes: number): Promise<void> {
    settings.value = await setCacheLimit(currentUserId(), bytes);
    await refresh();
  }

  function updateAutoSync(enabled: boolean): void {
    settings.value = setAutoSync(enabled);
  }

  function reset(): void {
    records.value = [];
    warnedOverLimit = false;
  }

  return {
    settings,
    records,
    usedBytes,
    keptBytes,
    keptOverLimit,
    keptPageIds,
    refresh,
    refreshAfterClose,
    downloadPage,
    toggleKeep,
    syncKeptPages,
    autoSync,
    updateCacheLimit,
    updateAutoSync,
    reset,
  };
});
