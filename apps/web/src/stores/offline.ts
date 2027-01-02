import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import * as Y from 'yjs';
import { useAuthStore } from './auth';
import { useEncryption } from '@/composables/useEncryption';
import { useToast } from '@/composables/useToast';
import { i18n } from '@/i18n';
import {
  workspaceCipher,
  workspaceEntryCipher,
  workspaceKey,
} from '@/composables/useWorkspaceCipher';
import { BridgeStoppedError } from '@/services/e2ee-doc';
import { EnvelopeSession, NoWorkspaceKeyError } from '@/services/envelope-session';
import { copyLineage, syncFormatOf } from '@/services/sync-format';
import type { WorkspaceKey } from '@/services/workspace-key';
import type { Organization } from '@librediary/shared';
import { envelopeDocumentName } from '@librediary/shared/utils';
import { pagesService } from '@/services/pages.service';
import { readServerState, syncFromServer } from '@/services/server-sync';
import { checkKeptPage } from '@/services/offline-gate';
import { writeBase, type OfflineTarget } from '@/services/offline-base';
import {
  deleteLocalDoc,
  hasLocalCopy,
  isLocalDocOpen,
  openLocalDoc,
  withAfterClose,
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
async function syncDocName(
  orgId: string,
  pageId: string
): Promise<{ docName: string; lineage: string; canEdit: boolean }> {
  const { page } = await pagesService.getPage(orgId, pageId, { fresh: true });
  if (page.syncState !== 'SYNCED' || !page.yjsLineage) {
    throw new Error(`Page ${pageId} does not sync`);
  }
  const lineage = page.yjsLineage;
  return { docName: `${orgId}/${pageId}/${lineage}`, lineage, canEdit: page.canEdit !== false };
}

/**
 * Bring a kept copy up to date from the server, then keep that state as the base of the next
 * offline edits. Nothing that this device edited offline is sent without the check: a page
 * that both sides changed is left as it is, and asks the member when it is opened.
 */
async function refreshKeptCopy(
  doc: Y.Doc,
  docName: string,
  target: OfflineTarget,
  canEdit: boolean
): Promise<void> {
  const verdict = await checkKeptPage({
    target,
    device: doc,
    readServer: () => readServerState(docName),
  });
  if (verdict === 'skip') {
    console.warn(`Kept page ${target.pageId} has offline edits and was not updated`);
    return;
  }
  await syncFromServer(doc, docName);
  // The copy is now the state of the server: it is the base of the next offline edits
  await writeBase(target, Y.encodeStateAsUpdate(doc), canEdit).catch((error: unknown) =>
    console.warn('Failed to keep the base of the page:', error)
  );
}

/**
 * What seals the copies of a workspace on this device: nothing when it is not encrypted.
 * @throws KeepOfflineError while it is locked
 */
async function sealingOf(org: Organization) {
  if (!org.isEncrypted) return { cipher: null, key: null };
  const cipher = await workspaceCipher(org.id);
  const key = await workspaceKey(org.id);
  if (!cipher || !key) throw new KeepOfflineError('locked');
  return { cipher, key };
}

/** The number of the key that seals the entries of a live page, or null for a readable page. */
function entryKeyEpoch(org: Organization, key: WorkspaceKey | null): number | null {
  const format = syncFormatOf(org);
  switch (format) {
    case 'readable':
      return null;
    case 'envelope':
      if (!key) throw new Error('A workspace with sealed pages has no key');
      return key.keyEpoch;
    case 'unknown':
      throw new Error('This version of the app cannot sync the page');
    default: {
      const other: never = format;
      throw new Error(`Unknown format ${String(other)}`);
    }
  }
}

/** Whether this device has the copy already. A sealed copy can be there without a record. */
async function isCopyKnown(target: OfflineTarget, isSealed: boolean): Promise<boolean> {
  const { userId, orgId, pageId, lineage } = target;
  const records = await listCachedPages(userId, orgId);
  if (records.some((r) => r.pageId === pageId && r.lineage === lineage)) return true;
  return isSealed && hasLocalCopy({ userId, orgId, pageId, lineage, encrypted: true });
}

/** Delete a copy that this download made. The error of the download is the one to report. */
async function dropNewCopy(target: OfflineTarget, epoch: number): Promise<void> {
  const { userId, orgId, pageId, lineage, cipher } = target;
  const nothing = { bytes: 0, lastOpenedAt: 0, kept: false };
  const record = { orgId, pageId, lineage, encrypted: !!cipher, ...nothing };
  await deleteLocalDoc(userId, record, epoch).catch((error: unknown) =>
    console.warn('Failed to delete a copy that never synced:', error)
  );
}

/**
 * Bring the copy of a page that syncs as readable updates up to date, and close it. No limit
 * check here: the caller applies it once the page is kept, so a page being kept is not evicted
 * before it is marked.
 */
async function refreshReadableCopy(target: OfflineTarget, docName: string, canEdit: boolean) {
  const doc = new Y.Doc();
  try {
    const persistence = await openLocalDoc(doc, target);
    try {
      await refreshKeptCopy(doc, docName, target, canEdit);
    } finally {
      await persistence.destroy();
    }
  } finally {
    doc.destroy();
  }
}

/** A kept page whose copy and sync are sealed entries (content format 2). */
interface SealedPage {
  target: OfflineTarget;
  /** The history of the page. `target.lineage` names the copy on this device. */
  lineage: string;
  /** The number of the key that seals the entries. `target.lineage` has it too. */
  keyEpoch: number;
  maxEntryBytes: number | null;
}

/**
 * refreshKeptCopy() for a page that syncs as sealed entries. The provider and the local copy
 * have the envelope document, and the check compares the readable pages.
 */
async function refreshSealedCopy(page: SealedPage, canEdit: boolean): Promise<void> {
  const { target, lineage, keyEpoch, maxEntryBytes } = page;
  const { userId, orgId, pageId } = target;
  if (!maxEntryBytes) throw new Error('The server did not say how large an entry may be');
  const name = envelopeDocumentName(orgId, pageId, lineage, keyEpoch);
  const session = await EnvelopeSession.open({
    key: `${userId}:${orgId}/${pageId}/${lineage}`,
    cipher: () => workspaceEntryCipher(orgId, keyEpoch),
    maxEntryBytes,
    // A download has no edit of its own: it only passes on the entries that the copy holds
    readOnly: true,
    openLocal: (envelope) => openLocalDoc(envelope, target),
  }).catch((error: unknown) => {
    const locked = error instanceof NoWorkspaceKeyError || error instanceof BridgeStoppedError;
    throw locked ? new KeepOfflineError('locked') : error;
  });
  try {
    if (!session.keepsCopy) throw new Error('The copy on this device cannot be updated');
    const verdict = await checkKeptPage({
      target,
      device: session.inner,
      holdsEntries: () => session.hasEntries,
      readServer: async () => session.openServer(await readServerState(name)),
    });
    if (verdict === 'skip') {
      console.warn(`Kept page ${pageId} has offline edits and was not updated`);
      return;
    }
    await syncFromServer(session.envelope, name, undefined, { confirm: true });
    session.confirmed();
    await session.whenApplied();
    await writeBase(target, Y.encodeStateAsUpdate(session.inner), canEdit).catch((error: unknown) =>
      console.warn('Failed to keep the base of the page:', error)
    );
  } finally {
    await session.close();
  }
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
    return withAfterClose(copy, () =>
      refresh().catch((error: unknown) => {
        console.warn('Failed to read the offline pages:', error);
      })
    );
  }

  /**
   * Fetch the page from the server into its local copy, without an editor.
   * @throws KeepOfflineError when offline or when the workspace is locked
   */
  async function downloadPage(pageId: string, epoch = localWriteEpoch()): Promise<void> {
    const orgId = useAuthStore().currentOrganizationId;
    const used = orgId ? await workspaceKey(orgId) : null;
    try {
      await downloadOnce(pageId, epoch);
    } catch (error) {
      // The server takes no document under this name: the workspace may have another key now
      const refused = error instanceof Error && error.message === 'update-or-reload';
      if (!refused || !orgId || !used) throw error;
      const now = await useEncryption().readWorkspaceKey(orgId, { fresh: true });
      if (now.kind !== 'key' || now.keyEpoch === used.keyEpoch) throw error;
      await downloadOnce(pageId, epoch);
    }
  }

  async function downloadOnce(pageId: string, epoch: number): Promise<void> {
    const authStore = useAuthStore();
    const userId = currentUserId();
    const org = authStore.currentOrganization;
    if (!org) throw new Error('No organization selected');
    if (!navigator.onLine) throw new KeepOfflineError('offline');
    // An open editor already keeps this copy up to date.
    if (isLocalDocOpen(org.id, pageId)) return;

    const { cipher, key } = await sealingOf(org);

    // Before the local copy is touched: a page that does not sync changes nothing
    // The copy of this history only: a copy of another history is never merged into it
    const { docName, lineage: history, canEdit } = await syncDocName(org.id, pageId);
    const keyEpoch = entryKeyEpoch(org, key);
    const lineage = copyLineage(history, keyEpoch);

    // Signed out (local data wiped) since the caller started: keep nothing.
    if (!localWriteAllowed(epoch)) return;
    const target = { userId, orgId: org.id, pageId, lineage, cipher };
    // Read now: `records` may not be loaded, and a copy must never be taken as new
    const hadCopy = await isCopyKnown(target, keyEpoch !== null);
    try {
      if (keyEpoch === null) return await refreshReadableCopy(target, docName, canEdit);
      const maxEntryBytes = authStore.entryMaxBytes;
      await refreshSealedCopy({ target, lineage: history, keyEpoch, maxEntryBytes }, canEdit);
    } catch (error) {
      // A new copy that never synced is empty: do not leave it looking cached.
      if (!hadCopy) await dropNewCopy(target, epoch);
      throw error;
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
