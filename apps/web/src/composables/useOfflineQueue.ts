import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { usePagesStore } from '@/stores/pages';
import { useAuthStore } from '@/stores/auth';
import { useEncryption } from '@/composables/useEncryption';
import { viewEpoch } from '@/composables/viewEpoch';
import { currentWorkspaceKey } from '@/composables/useWorkspaceCipher';
import { OFFLINE_QUEUE_STORAGE_KEY } from '@/services/local-db';

const STORAGE_KEY = OFFLINE_QUEUE_STORAGE_KEY;

export interface QueuedCapture {
  id: string;
  title: string;
  body: string;
  parentId: string | null;
  orgId: string;
  createdAt: string;
  /** Set once the page exists, so a retry after a failed body write does not create it again. */
  pageId?: string;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Turn a plain-text capture body into editor HTML: one paragraph per
 * non-empty line, with all markup escaped.
 */
export function captureBodyToHtml(body: string): string {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => `<p>${line.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c)}</p>`)
    .join('');
}

type CaptureContent = Pick<QueuedCapture, 'title' | 'body' | 'parentId' | 'pageId'>;

/**
 * Create the page for a capture (unless it already has a pageId), then write
 * its body. onCreated runs as soon as the page exists, so a caller can keep
 * the id if the body write fails.
 */
export async function writeCapturePage(
  pagesStore: ReturnType<typeof usePagesStore>,
  capture: CaptureContent,
  onCreated: (pageId: string) => void = () => {}
): Promise<string> {
  let pageId = capture.pageId;
  if (!pageId) {
    const page = await pagesStore.createPage({
      title: capture.title || 'Untitled',
      parentId: capture.parentId ?? undefined,
    });
    pageId = page.id;
    onCreated(pageId);
  }
  const htmlContent = captureBodyToHtml(capture.body);
  if (htmlContent) {
    await pagesStore.updatePageData(pageId, { htmlContent });
  }
  return pageId;
}

function generateId(): string {
  return `capture-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function loadQueue(): QueuedCapture[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveQueue(queue: QueuedCapture[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
}

/**
 * Queues quick captures in localStorage when offline.
 * Processes the queue automatically when the browser comes back online, the
 * workspace unlocks or the current workspace changes.
 */
export function useOfflineQueue() {
  const pagesStore = usePagesStore();
  const authStore = useAuthStore();
  const { isUnlocked } = useEncryption();

  const queue = ref<QueuedCapture[]>(loadQueue());
  const processing = ref(false);
  // A trigger arrived during a run, so the run must look at the queue again
  let runAgain = false;

  const pending = computed(() => queue.value);

  function enqueue(capture: Omit<QueuedCapture, 'id' | 'createdAt'>): string {
    const item: QueuedCapture = {
      ...capture,
      id: generateId(),
      createdAt: new Date().toISOString(),
    };

    queue.value = [...queue.value, item];
    saveQueue(queue.value);
    return item.id;
  }

  /**
   * A capture belongs to the org it was made in. The pages store works on the
   * current org only, so other orgs' captures wait until it is current.
   * Content for an encrypted org must be encrypted, so it waits for unlock.
   */
  function isReplayable(item: QueuedCapture): boolean {
    if (item.orgId !== authStore.currentOrganizationId) return false;
    return !(authStore.currentOrganization?.isEncrypted && !isUnlocked.value);
  }

  function persistItem(item: QueuedCapture): void {
    queue.value = queue.value.map((q) => (q.id === item.id ? { ...item } : q));
    saveQueue(queue.value);
  }

  /** Returns false when the item failed and stays queued for a retry. */
  async function replay(item: QueuedCapture): Promise<boolean> {
    try {
      await writeCapturePage(pagesStore, item, (pageId) => {
        item.pageId = pageId;
        persistItem(item);
        // The pages store would now send the body to another workspace
        if (item.body && !isReplayable(item)) {
          throw new Error('The workspace changed before the body write');
        }
      });
      remove(item.id);
      return true;
    } catch (error) {
      console.warn('Failed to process queued capture:', item.id, error);
      return false;
    }
  }

  /** A member who unlocked may still have no key: create no page for that body yet. */
  async function canSend(item: QueuedCapture): Promise<boolean> {
    if (!isReplayable(item)) return false;
    if (item.body && (await currentWorkspaceKey()).kind === 'locked') return false;
    // The workspace may have changed while the key was read
    return isReplayable(item);
  }

  /** Send what can be sent now. Stops at the first failure. */
  async function replayPending(): Promise<number> {
    let processed = 0;
    const items = queue.value.filter(isReplayable).map((q) => ({ ...q }));
    for (const item of items) {
      // A workspace switch or a lock during the run holds the rest back.
      // No await for a title-only capture, so a run starts sending at once.
      if (!isReplayable(item) || (item.body && !(await canSend(item)))) continue;
      if (!(await replay(item))) break;
      processed++;
    }
    return processed;
  }

  async function processQueue(): Promise<number> {
    if (processing.value) {
      runAgain = true;
      return 0;
    }
    if (queue.value.length === 0) return 0;

    processing.value = true;
    let processed = 0;
    try {
      do {
        runAgain = false;
        processed += await replayPending();
      } while (runAgain && navigator.onLine);
    } finally {
      processing.value = false;
    }
    return processed;
  }

  function remove(captureId: string): void {
    queue.value = queue.value.filter((q) => q.id !== captureId);
    saveQueue(queue.value);
  }

  function clear(): void {
    queue.value = [];
    saveQueue([]);
  }

  // Auto-process when coming back online
  function handleOnline() {
    processQueue();
  }

  // viewEpoch moves when an unlock completes, which isUnlocked does not show
  // for a member who unlocked before an admin granted access
  watch([isUnlocked, () => authStore.currentOrganizationId, viewEpoch], () => {
    if (navigator.onLine && queue.value.length > 0) processQueue();
  });

  onMounted(() => {
    window.addEventListener('online', handleOnline);
    // Process any pending items if we're already online
    if (navigator.onLine && queue.value.length > 0) {
      processQueue();
    }
  });

  onUnmounted(() => {
    window.removeEventListener('online', handleOnline);
  });

  return {
    pending,
    processing,
    enqueue,
    processQueue,
    remove,
    clear,
  };
}

/** Reset helper for tests */
export function _resetOfflineQueue(): void {
  localStorage.removeItem(STORAGE_KEY);
}
