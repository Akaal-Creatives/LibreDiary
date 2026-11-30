import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { useAuthStore } from './auth';
import { useToast } from '@/composables/useToast';
import { workspaceCipher } from '@/composables/useWorkspaceCipher';
import { i18n } from '@/i18n';
import {
  listUploads,
  loadUploadBlob,
  queueUpload,
  removeUpload,
  replayUploads,
  type UploadOutboxEntry,
  type UploadReplayResult,
} from '@/services/upload-offline';

/** First wait before a stopped upload replay tries again; it doubles up to the maximum. */
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** Images added offline: the queue, the local previews and the upload replay. */
export const useUploadsStore = defineStore('uploads', () => {
  /** Queued images of the signed-in user, all workspaces. */
  const entries = ref<UploadOutboxEntry[]>([]);
  /** Object URLs of the local bytes, by queue id. */
  const previews = new Map<string, Promise<string | null>>();
  let syncing: Promise<UploadReplayResult | null> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = RETRY_BASE_MS;

  /** Server URL by queue id, for the images that are uploaded but not yet swapped in the page. */
  const readyUrls = computed(
    () => new Map(entries.value.flatMap((e) => (e.url ? [[e.id, e.url] as const] : [])))
  );

  function signedInUserId(): string | null {
    return useAuthStore().user?.id ?? null;
  }

  async function refresh(): Promise<void> {
    const userId = signedInUserId();
    entries.value = userId ? await listUploads(userId) : [];
  }

  /**
   * Queue an image of the current workspace and start the upload when the
   * browser says it is online. Returns the queue id.
   * @throws when signed out, or when an encrypted workspace is locked
   */
  async function queueImage(file: File, orgId: string, pageId: string | null): Promise<string> {
    const userId = signedInUserId();
    if (!userId) throw new Error('Not signed in');
    const org = useAuthStore().currentOrganization;
    let cipher = null;
    if (org?.id === orgId && org.isEncrypted) {
      cipher = await workspaceCipher(orgId);
      if (!cipher) throw new Error('The workspace is locked');
    }
    const id = crypto.randomUUID();
    if (!(await queueUpload(userId, { id, orgId, pageId, file, cipher }))) {
      throw new Error('Signed out during the upload');
    }
    await refresh();
    if (navigator.onLine) requestSync();
    return id;
  }

  /** A local object URL for a queued image, or null when this browser does not hold it. */
  function previewUrl(id: string): Promise<string | null> {
    let preview = previews.get(id);
    if (!preview) {
      const userId = signedInUserId();
      preview = userId
        ? loadUploadBlob(userId, id, workspaceCipher).then((blob) =>
            blob ? URL.createObjectURL(blob) : null
          )
        : Promise.resolve(null);
      previews.set(id, preview);
    }
    return preview;
  }

  function forgetPreview(id: string): void {
    const preview = previews.get(id);
    previews.delete(id);
    preview?.then((url) => url && URL.revokeObjectURL(url)).catch(() => undefined);
  }

  /** The page now shows the server URL of these images: drop them from the queue. */
  async function swapped(ids: string[]): Promise<void> {
    const userId = signedInUserId();
    if (!userId || ids.length === 0) return;
    await Promise.all(ids.map((id) => removeUpload(userId, id)));
    ids.forEach(forgetPreview);
    await refresh();
  }

  function cancelRetry(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryDelay = RETRY_BASE_MS;
  }

  function scheduleRetry(): void {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      requestSync();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  }

  function requestSync(): void {
    sync().catch((error: unknown) => {
      console.error('Failed to upload the offline images:', error);
      scheduleRetry();
    });
  }

  /** Upload the queued images. One run at a time; a stopped run tries again on a timer. */
  function sync(): Promise<UploadReplayResult | null> {
    if (syncing) return syncing;
    syncing = (async () => {
      const userId = signedInUserId();
      if (!userId || !navigator.onLine) return null;
      const result = await replayUploads(userId, workspaceCipher);
      if (result.stopped) scheduleRetry();
      else cancelRetry();
      result.dropped.forEach(({ entry }) => forgetPreview(entry.id));
      if (result.dropped.length > 0) {
        useToast().warning(i18n.global.t('offline.uploads.dropped', result.dropped.length));
      }
      await refresh();
      return result;
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  }

  function reset(): void {
    cancelRetry();
    for (const id of [...previews.keys()]) forgetPreview(id);
    entries.value = [];
  }

  return {
    entries,
    readyUrls,
    refresh,
    queueImage,
    previewUrl,
    swapped,
    sync,
    requestSync,
    reset,
  };
});
