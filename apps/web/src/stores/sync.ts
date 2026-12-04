import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import { i18n } from '@/i18n';
import { useDatabasesStore } from './databases';
import { useUploadsStore } from './uploads';
import { usePagesStore } from './pages';
import {
  docSyncStates,
  removeDocSyncState,
  setDocSyncState,
  type DocSyncState,
} from '@/services/doc-sync-state';

export type SyncStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

/**
 * The one state the header shows, highest priority first: a failed save, no
 * connection, changes on their way, overwritten values to look at, a REST
 * save running, then a short "synced" after the queue empties.
 */
type HeaderSyncState =
  'error' | 'offline' | 'syncing' | 'conflict' | 'saving' | 'pending' | 'synced' | 'idle';

/** How long "Synced" shows after the last queued change reached the server. */
export const SYNCED_FLASH_MS = 3_000;

interface SyncOperation {
  id: string;
  type: string;
  status: SyncStatus;
  startedAt: number;
  error?: string;
}

export const useSyncStore = defineStore('sync', () => {
  // ===========================================
  // STATE
  // ===========================================

  const operations = ref<Map<string, SyncOperation>>(new Map());
  const lastSavedAt = ref<number | null>(null);
  /** The browser's own online flag (navigator.onLine and its events). */
  const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine);
  /** Open pages by document name (written by useCollaboration). */
  const docs = computed<ReadonlyMap<string, DocSyncState>>(() => docSyncStates);
  const syncedFlash = ref(false);
  let syncedTimer: ReturnType<typeof setTimeout> | null = null;
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => setOnline(true));
    window.addEventListener('offline', () => setOnline(false));
  }

  // ===========================================
  // GETTERS
  // ===========================================

  /**
   * Current global sync status - prioritizes active states
   */
  const status = computed<SyncStatus>(() => {
    const ops = Array.from(operations.value.values());

    if (ops.some((op) => op.status === 'error')) {
      return 'error';
    }
    if (ops.some((op) => op.status === 'saving')) {
      return 'saving';
    }
    if (ops.some((op) => op.status === 'pending')) {
      return 'pending';
    }
    if (lastSavedAt.value && Date.now() - lastSavedAt.value < 2000) {
      return 'saved';
    }
    return 'idle';
  });

  /**
   * Changes on this device that the server does not have yet: one per queued
   * database change, one per queued image, one per page with a queued title or
   * icon, one per open page with edits the
   * server has not confirmed.
   */
  const pendingCount = computed(() => {
    const pages = [...docs.value.values()].filter((d) => d.unsynced).length;
    return (
      useDatabasesStore().totalPending +
      useUploadsStore().entries.length +
      usePagesStore().pendingPagePatches +
      pages
    );
  });

  /** Database cells whose value an offline edit overwrote, in every database. */
  const conflictCount = computed(() => useDatabasesStore().totalConflicts);

  /** No network, or an open page lost its connection to the server. */
  const isOffline = computed(
    () => !online.value || [...docs.value.values()].some((d) => d.status === 'disconnected')
  );

  const headerState = computed<HeaderSyncState>(() => {
    if (status.value === 'error') return 'error';
    if (isOffline.value) return 'offline';
    if (pendingCount.value > 0) return 'syncing';
    if (conflictCount.value > 0) return 'conflict';
    if (status.value === 'saving' || status.value === 'pending') return status.value;
    if (syncedFlash.value || status.value === 'saved') return 'synced';
    return 'idle';
  });

  const headerMessages: Record<HeaderSyncState, () => string> = {
    error: () => i18n.global.t('sync.error'),
    offline: () =>
      pendingCount.value > 0
        ? i18n.global.t('sync.offlineWaiting', { count: pendingCount.value }, pendingCount.value)
        : i18n.global.t('sync.offline'),
    syncing: () => i18n.global.t('sync.syncing', { count: pendingCount.value }, pendingCount.value),
    conflict: () =>
      i18n.global.t('sync.conflict', { count: conflictCount.value }, conflictCount.value),
    saving: () => i18n.global.t('sync.saving'),
    pending: () => i18n.global.t('sync.pending'),
    synced: () => i18n.global.t('sync.synced'),
    idle: () => '',
  };

  const headerMessage = computed(() => headerMessages[headerState.value]());

  // Show "Synced" for a moment when the last waiting change reached the server
  watch(
    () => pendingCount.value === 0 && !isOffline.value,
    (drained, before) => {
      if (!drained || before !== false) return;
      syncedFlash.value = true;
      if (syncedTimer) clearTimeout(syncedTimer);
      syncedTimer = setTimeout(() => {
        syncedFlash.value = false;
        syncedTimer = null;
      }, SYNCED_FLASH_MS);
    }
  );

  /**
   * Whether there are any pending or saving operations
   */
  const isSyncing = computed(() => {
    return status.value === 'pending' || status.value === 'saving';
  });

  /**
   * Whether there are any errors
   */
  const hasError = computed(() => {
    return status.value === 'error';
  });

  /**
   * Human-readable status message
   */
  const statusMessage = computed(() => {
    const { t } = i18n.global;
    switch (status.value) {
      case 'pending':
        return t('sync.pending');
      case 'saving':
        return t('sync.saving');
      case 'saved':
        return t('sync.saved');
      case 'error':
        return t('sync.error');
      default:
        return '';
    }
  });

  // ===========================================
  // ACTIONS
  // ===========================================

  /**
   * Start tracking a new sync operation
   */
  function startOperation(id: string, type: string = 'content'): void {
    operations.value.set(id, {
      id,
      type,
      status: 'pending',
      startedAt: Date.now(),
    });
  }

  /**
   * Mark an operation as actively saving
   */
  function markSaving(id: string): void {
    const op = operations.value.get(id);
    if (op) {
      op.status = 'saving';
    }
  }

  /**
   * Mark an operation as completed successfully
   */
  function markSaved(id: string): void {
    operations.value.delete(id);
    lastSavedAt.value = Date.now();
  }

  /**
   * Mark an operation as failed
   */
  function markError(id: string, error?: string): void {
    const op = operations.value.get(id);
    if (op) {
      op.status = 'error';
      op.error = error;
    }
  }

  /**
   * Clear error state for an operation
   */
  function clearError(id: string): void {
    operations.value.delete(id);
  }

  function setOnline(value: boolean): void {
    online.value = value;
  }

  /** Called by an open page on every change of its server connection. */
  function setDocState(name: string, state: Partial<DocSyncState>): void {
    setDocSyncState(name, state);
  }

  /** The page was closed. */
  function removeDoc(name: string): void {
    removeDocSyncState(name);
  }

  /**
   * Clear all operations
   */
  function reset(): void {
    operations.value.clear();
    lastSavedAt.value = null;
    docSyncStates.clear();
    syncedFlash.value = false;
    if (syncedTimer) clearTimeout(syncedTimer);
    syncedTimer = null;
  }

  return {
    // State
    operations,
    lastSavedAt,
    // Getters
    status,
    isSyncing,
    hasError,
    statusMessage,
    online,
    docs,
    pendingCount,
    conflictCount,
    isOffline,
    headerState,
    headerMessage,
    // Actions
    setOnline,
    setDocState,
    removeDoc,
    startOperation,
    markSaving,
    markSaved,
    markError,
    clearError,
    reset,
  };
});
