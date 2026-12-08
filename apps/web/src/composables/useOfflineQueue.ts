import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { usePagesStore } from '@/stores/pages';
import { useAuthStore } from '@/stores/auth';
import { useEncryption, type SealedText } from '@/composables/useEncryption';
import { viewEpoch } from '@/composables/viewEpoch';
import { OFFLINE_QUEUE_STORAGE_KEY } from '@/services/local-db';
import { WorkspaceLockedError, currentWorkspaceKey } from '@/composables/useWorkspaceCipher';
import { useToast } from '@/composables/useToast';
import { incomingCopyRefusal, isIncomingCopyStored, isStaleBodyRefusal } from '@/utils/readOnly';
import { i18n } from '@/i18n';

const STORAGE_KEY = OFFLINE_QUEUE_STORAGE_KEY;

export interface QueuedCapture {
  id: string;
  title: string;
  /** Empty when the body is sealed: an encrypted org's text never sits here */
  body: string;
  /** The body of an encrypted org's capture, sealed to the user's own public key */
  sealedBody?: SealedText;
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

const EMPTY_BODIES = new Set(['', '<p></p>', '<p><br></p>']);

/**
 * Add `html` to the end of the page as the server holds it now. When the page
 * changes between the read and the write, this is done once more.
 * @throws when the page cannot be read as text, or changed both times
 */
async function appendToPage(
  pagesStore: ReturnType<typeof usePagesStore>,
  pageId: string,
  html: string,
  triesLeft = 2
): Promise<void> {
  const page = await pagesStore.fetchPage(pageId, { fresh: true });
  if (pagesStore.isCiphertext(pageId)) throw new WorkspaceLockedError();
  const current = page.htmlContent ?? '';
  // An earlier try was stored and only its answer was lost
  if (current.includes(html)) return;
  try {
    await pagesStore.updatePageData(pageId, {
      htmlContent: EMPTY_BODIES.has(current) ? html : current + html,
      expectedRevision: page.contentRevision,
      // Quick capture means "add this to the page": a live page keeps that with the text
      source: 'quick-capture',
    });
  } catch (error) {
    if (!isStaleBodyRefusal(error) || triesLeft === 1) throw error;
    await appendToPage(pagesStore, pageId, html, triesLeft - 1);
  }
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
    await appendToPage(pagesStore, pageId, htmlContent);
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
  const encryption = useEncryption();
  const { isUnlocked } = encryption;

  const queue = ref<QueuedCapture[]>(loadQueue());
  const processing = ref(false);
  // A trigger arrived during a run, so the run must look at the queue again
  let runAgain = false;

  const pending = computed(() => queue.value);

  /** Only an org known to be plain may keep a body as readable text. */
  function mustSeal(orgId: string): boolean {
    const org = authStore.organizations.find((o) => o.id === orgId);
    return org?.isEncrypted !== false;
  }

  function hasBody(item: QueuedCapture): boolean {
    return !!item.body || !!item.sealedBody;
  }

  /** The capture as it may be stored: an encrypted org's body sealed. */
  async function storable<T extends Pick<QueuedCapture, 'body' | 'orgId'>>(capture: T): Promise<T> {
    if (!capture.body || !mustSeal(capture.orgId)) return capture;
    const userId = authStore.user?.id;
    if (!userId) throw new Error('No signed-in user to seal the capture for');
    const sealedBody = await encryption.sealForSelf(capture.body, userId);
    return { ...capture, body: '', sealedBody };
  }

  /**
   * @throws when an encrypted org's body cannot be sealed; nothing is stored then
   */
  function enqueue(capture: Omit<QueuedCapture, 'id' | 'createdAt'>): Promise<string> {
    const add = (stored: Omit<QueuedCapture, 'id' | 'createdAt'>): string => {
      const item: QueuedCapture = {
        ...stored,
        id: generateId(),
        createdAt: new Date().toISOString(),
      };
      queue.value = [...queue.value, item];
      saveQueue(queue.value);
      return item.id;
    };
    // A capture with nothing to seal is queued at once, before any await
    if (!capture.body || !mustSeal(capture.orgId)) return Promise.resolve(add(capture));
    return storable(capture).then(add);
  }

  /** Seal the readable bodies an older version stored for encrypted orgs. */
  async function sealStoredBodies(): Promise<void> {
    const legacy = queue.value.filter((q) => q.body && mustSeal(q.orgId));
    const sealed = new Map<string, QueuedCapture>();
    for (const item of legacy) {
      try {
        sealed.set(item.id, await storable(item));
      } catch (error) {
        // No public key on this device yet: the body stays until it is sent
        console.warn('Could not seal a stored capture:', item.id, error);
      }
    }
    queue.value = queue.value.map((q) => sealed.get(q.id) ?? q);
    saveQueue(queue.value);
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

  /**
   * `changed` and `failed` items stay queued. Only `failed` stops the run:
   * `changed` is about one page.
   */
  async function replay(item: QueuedCapture): Promise<'sent' | 'changed' | 'failed'> {
    let body = item.body;
    if (item.sealedBody) {
      try {
        body = await encryption.openSealed(item.sealedBody);
      } catch (error) {
        // Sealed to another key: keep it, and do not hold back the others
        console.warn('Could not open a queued capture:', item.id, error);
        useToast().error(i18n.global.t('quickCapture.failedToSave'));
        return 'changed';
      }
    }
    try {
      await writeCapturePage(pagesStore, { ...item, body }, (pageId) => {
        item.pageId = pageId;
        persistItem(item);
        // The pages store would now send the body to another workspace
        if (body && !isReplayable(item)) {
          throw new Error('The workspace changed before the body write');
        }
      });
      remove(item.id);
      return 'sent';
    } catch (error) {
      // The live page has the note, as an incoming copy that waits for a member
      if (isIncomingCopyStored(error)) {
        remove(item.id);
        useToast().info(i18n.global.t('pageBody.storedForReview'));
        return 'sent';
      }
      console.warn('Failed to process queued capture:', item.id, error);
      const refusal = incomingCopyRefusal(error);
      if (refusal) {
        useToast().error(i18n.global.t(`quickCapture.${refusal}`));
        return 'changed';
      }
      if (!isStaleBodyRefusal(error)) return 'failed';
      useToast().error(i18n.global.t('quickCapture.pageChanged'));
      return 'changed';
    }
  }

  /** A member who unlocked may still have no key: create no page for that body yet. */
  async function canSend(item: QueuedCapture): Promise<boolean> {
    if (!isReplayable(item)) return false;
    if (hasBody(item) && (await currentWorkspaceKey()).kind === 'locked') return false;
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
      if (!isReplayable(item) || (hasBody(item) && !(await canSend(item)))) continue;
      const outcome = await replay(item);
      if (outcome === 'failed') break;
      if (outcome === 'sent') processed++;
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
    const userId = authStore.user?.id;
    if (userId && authStore.organizations.some((o) => o.isEncrypted !== false)) {
      // A device copy of the public key lets a capture be sealed offline later
      void encryption
        .prefetchOwnPublicKey(userId)
        .catch((error: unknown) => console.warn('Could not read the public key:', error));
    }
    // Any pending items go once the stored bodies are sealed, so a send
    // cannot write a readable body back over a sealed one
    const startQueue = () => {
      if (navigator.onLine && queue.value.length > 0) processQueue();
    };
    if (queue.value.some((q) => q.body && mustSeal(q.orgId))) {
      sealStoredBodies()
        .catch((error: unknown) => console.warn('Could not seal stored captures:', error))
        .finally(startQueue);
    } else {
      startQueue();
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
