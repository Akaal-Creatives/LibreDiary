<script setup lang="ts">
import {
  ref,
  computed,
  defineAsyncComponent,
  onMounted,
  watch,
  onBeforeUnmount,
  onUnmounted,
  shallowRef,
} from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { usePagesStore, useAuthStore } from '@/stores';
import { useCollaboration } from '@/composables';
import { useTitleSave, blurIfFocused, titlePageId } from '@/composables/useTitleSave';
import { useLocalPageCopy } from '@/composables/useLocalPageCopy';
import { usePageSync } from '@/composables/usePageSync';
import { useSealedSync } from '@/composables/useSealedSync';
import SealedSyncNotices from '@/components/SealedSyncNotices.vue';
import { isGateRefusal } from '@/composables/useCollaboration';
import { useHeldCanvas } from '@/composables/useHeldCanvas';
import { adoptCanvasOnOpen, mayAdoptCanvas } from '@/services/canvas-adoption';
import HeldCopyViewOnly from '@/components/HeldCopyViewOnly.vue';
import NoticeCard from '@/components/NoticeCard.vue';
import { ApiError } from '@/services/api';
import PageBreadcrumbs from '@/components/PageBreadcrumbs.vue';
import PageBodyNotices from '@/components/PageBodyNotices.vue';
import PageConnectionBanner from '@/components/PageConnectionBanner.vue';
import CanvasToolbar from '@/components/canvas/CanvasToolbar.vue';
import WhiteboardCanvas from '@/components/canvas/WhiteboardCanvas.vue';
import { useCanvasCollab } from '@/components/canvas/useCanvasCollab';
import type { ElementType } from '@/components/canvas/canvasTypes';
import type { LivePage } from '@/services/saved-copy';

const VersionHistoryModal = defineAsyncComponent(
  () => import('@/components/VersionHistoryModal.vue')
);

const props = defineProps<{ canvasId: string }>();

/** Stored as the title of a canvas with no name, as createCanvas() does. */
const DEFAULT_CANVAS_TITLE = 'Untitled Canvas';

const { t } = useI18n();
const pagesStore = usePagesStore();
const authStore = useAuthStore();
const router = useRouter();

const loading = ref(true);
const error = ref<string | null>(null);
const canvasTitle = ref('');
// The page fetch failed with no network; the local copy may still hold the canvas
const fetchFailedOffline = ref(false);
// The server sent the canvas
const fetched = ref(false);
const activeTool = ref<ElementType | 'select'>('select');
const canvasRef = shallowRef<InstanceType<typeof WhiteboardCanvas> | null>(null);
// Set from the fetched page; offline, the local canvas stays editable
const canEdit = ref(false);
const readOnly = ref(false);
const { saveTitleLater, flushTitle } = useTitleSave((pageId) => {
  if (pageId === props.canvasId) setCanEdit(false);
});

function setCanEdit(allowed: boolean) {
  canEdit.value = allowed;
  readOnly.value = !allowed;
}
const titleHeading = ref<HTMLElement | null>(null);

const documentName = computed(() => {
  const orgId = authStore.currentOrganizationId;
  return orgId ? `${orgId}/${props.canvasId}` : null;
});

const { openLocalCopy } = useLocalPageCopy();
// One attempt for each visit of a canvas: a conflict reads the page again, and never loops
let adoptionAttemptedFor: string | null = null;

// Only a canvas that the server marks SYNCED gets a provider
const pageSync = usePageSync(() => props.canvasId, {
  reload: () => void loadCanvas(),
  outdated: () => {
    error.value = t('pageBody.outdated');
    loading.value = false;
  },
});

// An end-to-end encrypted workspace whose canvases sync as sealed entries
const sealed = useSealedSync({
  canWrite: () => (fetched.value || fetchFailedOffline.value ? canEdit.value : null),
  onLocked: () => heldCanvas.reset(),
});
const isLocked = computed(() => sealed.locked.value);

const {
  isConnected,
  isReadOnly,
  connectionError,
  connectedUsers,
  ydoc,
  isLocalLoaded,
  sessionExpired,
  disconnect: disconnectCollaboration,
} = useCollaboration({
  documentName: () => documentName.value,
  enabled: () => !!documentName.value,
  syncLineage: () => pageSync.lineage.value,
  // Offline, or before the fetch: the copy of the history that the cached page names
  localLineage: () => {
    const cached = pagesStore.pages.get(props.canvasId);
    return cached?.syncState === 'SYNCED' ? (cached.yjsLineage ?? null) : null;
  },
  openLocal: openLocalCopy,
  sealed: sealed.sync,
  onSynced: () => {
    pageSync.forgetRefusal();
    loading.value = false;
    // The copy of this device from before the canvas was live joins the canvas
    void heldCanvas.run();
  },
  onServerReset: () => pageSync.closedByServer(),
  // A member's right to edit changed: read the page again, and follow it
  onStateless: (payload) => {
    if (!payload.includes('access-changed')) return;
    const canvasId = props.canvasId;
    pagesStore
      .fetchPage(canvasId, { fresh: true })
      .then((page) => {
        if (props.canvasId === canvasId) setCanEdit(page.canEdit !== false);
      })
      .catch((error: unknown) =>
        console.warn('Failed to read the new access to the canvas:', error)
      );
  },
  onAuthenticationFailed: (reason) => {
    // An expired session keeps the canvas and the local edits; a banner asks
    // the user to sign in again.
    if (sessionExpired.value) return;
    if (isGateRefusal(reason)) return pageSync.refused();
    error.value = t('canvas.collaborationFailed', { reason });
    loading.value = false;
  },
});

const heldCanvas = useHeldCanvas({
  canvasId: () => props.canvasId,
  liveDoc: () => ydoc.value,
  canEdit: () => canEdit.value,
});

// Canvas elements synced via Yjs
const { elements, addElement, updateElement, deleteElement } = useCanvasCollab(ydoc);

// The page response decides; the scope of the provider is a second source
const mayEdit = computed(
  () => canEdit.value && !isReadOnly.value && !isLocked.value && !sealed.finishing.value
);
const viewOnly = computed(() => readOnly.value || isReadOnly.value);

const showSavedCopies = ref(false);

/**
 * The live canvas that can take a saved copy back, or null. Offline the canvas is editable but
 * not live, so only a canvas that syncs and is connected takes a copy.
 */
function liveForRestore(): LivePage | null {
  const doc = ydoc.value;
  const orgId = authStore.currentOrganizationId;
  if (!doc || !orgId || !mayEdit.value || !pageSync.lineage.value || !isConnected.value) {
    return null;
  }
  const canvasId = props.canvasId;
  return {
    orgId,
    pageId: canvasId,
    editor: null,
    doc,
    current: () => props.canvasId === canvasId && ydoc.value === doc,
  };
}

/** A canvas has no versions: nothing is saved before a restore. */
const noRevision = () => Promise.resolve(null);

onMounted(() => {
  window.addEventListener('online', reloadWhenOnline);
  void loadCanvas();
});

/** Opened offline, the canvas has no provider: fetch its state once online. */
function reloadWhenOnline() {
  if (fetchFailedOffline.value) void loadCanvas();
}

watch(
  () => props.canvasId,
  () => {
    blurIfFocused(titleHeading.value);
    void flushTitle();
    // useCollaboration moves to the new document itself: a disconnect here
    // would cancel that connection.
    canvasTitle.value = '';
    pageSync.forgetRefusal();
    heldCanvas.reset();
    showSavedCopies.value = false;
    adoptionAttemptedFor = null;
    void loadCanvas();
  }
);

onBeforeUnmount(() => blurIfFocused(titleHeading.value));

onUnmounted(() => {
  heldCanvas.reset();
  window.removeEventListener('online', reloadWhenOnline);
  void flushTitle();
  disconnectCollaboration();
  pagesStore.setCurrentPage(null);
});

// The local copy has elements: show them now, without waiting for the server.
// Offline, a canvas with no local elements is not available. A canvas that does
// not sync has nothing more to wait for.
watch(
  () => [isLocalLoaded.value, fetchFailedOffline.value, fetched.value] as const,
  ([localLoaded, fetchFailed, wasFetched]) => {
    if (!localLoaded) return;
    if (wasFetched && !pageSync.lineage.value) {
      loading.value = false;
    } else if (ydoc.value && ydoc.value.getMap('canvas-elements').size > 0) {
      // The cached page named the history of the copy after the first look found none
      if (error.value === t('offline.pageUnavailable')) error.value = null;
      loading.value = false;
    } else if (fetchFailed) {
      error.value = t('offline.pageUnavailable');
      loading.value = false;
    }
  }
);

// Offline: the title comes from the cached page tree, which may load later
watch(
  () => (fetchFailedOffline.value ? pagesStore.pages.get(props.canvasId)?.title : undefined),
  (cachedTitle) => {
    if (cachedTitle !== undefined) canvasTitle.value = cachedTitle;
  }
);

async function loadCanvas() {
  const canvasId = props.canvasId;
  loading.value = true;
  error.value = null;
  fetchFailedOffline.value = false;
  fetched.value = false;
  pageSync.clear();
  canEdit.value = false;
  readOnly.value = false;
  pagesStore.setCurrentPage(canvasId);

  try {
    // Fresh: the copy in memory may carry an old right to edit
    const page = await pagesStore.fetchPage(canvasId, { fresh: true });
    // The user moved to another canvas while this fetch ran: drop the result
    if (props.canvasId !== canvasId) return;
    canvasTitle.value = page.title;
    setCanEdit(page.canEdit !== false);
    pageSync.apply(page, canvasId);
    fetched.value = true;
    pagesStore.expandToPage(canvasId);
    setTimeout(() => {
      if (loading.value) loading.value = false;
    }, 5000);
    // The canvas opens at once. Going live happens beside it, and reads the page again after
    void adoptOnOpen(page, canvasId);
  } catch (e) {
    if (props.canvasId !== canvasId) return;
    handleLoadError(e);
  }
}

/**
 * A canvas that is not live yet becomes live when a member who can edit opens it: its state on
 * the server is the canvas, so nothing is compared. The page is read again when it became live.
 */
async function adoptOnOpen(
  page: { syncState?: string; canEdit?: boolean; contentRevision: number },
  canvasId: string
): Promise<boolean> {
  const orgId = authStore.currentOrganizationId;
  if (!orgId || !mayAdoptCanvas(page, navigator.onLine) || adoptionAttemptedFor === canvasId) {
    return false;
  }
  adoptionAttemptedFor = canvasId;
  try {
    const result = await adoptCanvasOnOpen({
      orgId,
      pageId: canvasId,
      revision: page.contentRevision,
    });
    if (props.canvasId !== canvasId) return true;
    if (result.kind !== 'adopted' && result.kind !== 'conflict') return false;
    await loadCanvas();
    return true;
  } catch (error) {
    // Nothing changed that the local canvas cannot carry on from
    console.warn('Failed to make the canvas live:', error);
    return false;
  }
}

function handleLoadError(e: unknown) {
  if (e instanceof ApiError && e.code === 'NETWORK_ERROR') {
    // Offline: the watch on the local copy shows it or reports it missing
    fetchFailedOffline.value = true;
    setCanEdit(true);
    return;
  }
  console.error(e);
  error.value = t('canvas.loadFailed');
  loading.value = false;
}

function updateTitle(event: Event) {
  if (!mayEdit.value) return;
  const el = event.target as HTMLElement;
  const text = el.textContent?.trim() ?? '';
  const newTitle = text || DEFAULT_CANVAS_TITLE;
  // Only a real edit saves: a blur of an unchanged (or still empty) heading
  // must not write the default or a stale title over the stored one
  if (text === canvasTitle.value.trim() || newTitle === canvasTitle.value) return;
  canvasTitle.value = newTitle;
  saveTitleLater(titlePageId(el), newTitle);
}

function signInAgain() {
  authStore.expireSession();
  router.push({ name: 'login', query: { redirect: router.currentRoute.value.fullPath } });
}

function exportPng() {
  canvasRef.value?.exportAsPng();
}
</script>

<template>
  <div class="canvas-view">
    <div class="canvas-breadcrumbs">
      <PageBreadcrumbs />
    </div>

    <!-- Loading -->
    <div v-if="loading" class="canvas-loading">
      <div class="loading-spinner" />
    </div>

    <!-- Error -->
    <div v-else-if="error" class="canvas-error">
      <p>{{ error }}</p>
      <button @click="loadCanvas">{{ t('common.tryAgain') }}</button>
    </div>

    <template v-else>
      <!-- Header -->
      <header class="canvas-header">
        <div class="canvas-meta">
          <span class="canvas-icon">🎨</span>
          <h1
            ref="titleHeading"
            class="canvas-title"
            :contenteditable="mayEdit"
            spellcheck="false"
            :data-placeholder="t('canvas.untitled')"
            :data-page-id="props.canvasId"
            @blur="updateTitle"
          >
            {{ canvasTitle }}
          </h1>
          <div class="canvas-info">
            <span v-if="isConnected" class="collab-status">
              <span class="collab-dot" />
              {{ t('canvas.editing', { count: connectedUsers.length }) }}
            </span>
          </div>
        </div>
        <div class="canvas-actions">
          <button
            type="button"
            class="action-btn"
            data-test="saved-copies"
            @click="showSavedCopies = true"
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.5" />
              <path
                d="M10 5.5V10L13 12"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span>{{ t('savedCopies.title') }}</span>
          </button>
          <button class="action-btn" :title="t('canvas.exportAsPng')" @click="exportPng">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M9 2.25v9M5.25 7.5L9 11.25l3.75-3.75M3 12.75v1.5a1.5 1.5 0 001.5 1.5h9a1.5 1.5 0 001.5-1.5v-1.5"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span>{{ t('canvas.exportPng') }}</span>
          </button>
        </div>
      </header>

      <PageConnectionBanner
        :session-expired="sessionExpired"
        :connection-error="connectionError"
        @sign-in="signInAgain"
      />

      <SealedSyncNotices v-bind="sealed.notices.value" />
      <PageBodyNotices :mode="isLocked ? 'locked' : null" :held="[]" :read-only="viewOnly" />
      <HeldCopyViewOnly :copies="heldCanvas.viewOnly.value" />
      <NoticeCard v-if="heldCanvas.notice.value" data-test="canvas-notice">
        <p>{{ heldCanvas.notice.value }}</p>
        <template #actions>
          <button
            type="button"
            class="notice-button"
            data-test="close-notice"
            @click="heldCanvas.notice.value = null"
          >
            {{ t('heldCopy.closeNotice') }}
          </button>
        </template>
      </NoticeCard>

      <!-- Canvas area -->
      <div class="canvas-body">
        <CanvasToolbar v-if="mayEdit" v-model:active-tool="activeTool" />
        <WhiteboardCanvas
          ref="canvasRef"
          :elements="elements"
          :active-tool="mayEdit ? activeTool : 'none'"
          :read-only="!mayEdit"
          @add-element="addElement"
          @update-element="updateElement"
          @delete-element="deleteElement"
        />
      </div>
    </template>

    <VersionHistoryModal
      :page-id="props.canvasId"
      :page-title="canvasTitle"
      :is-open="showSavedCopies"
      :access="mayEdit ? 'ready' : 'read-only'"
      :schema="null"
      :prepare="noRevision"
      :live="liveForRestore"
      canvas
      @close="showSavedCopies = false"
    />
  </div>
</template>

<style scoped>
.canvas-view {
  display: flex;
  flex-direction: column;
  height: 100vh;
  overflow: hidden;
}

.canvas-breadcrumbs {
  padding: var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
}

.canvas-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
}

.loading-spinner {
  width: 32px;
  height: 32px;
  border: 3px solid var(--color-border);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.canvas-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  flex: 1;
  gap: var(--space-4);
  color: var(--color-text-secondary);
}

.canvas-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
}

.canvas-meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.canvas-icon {
  font-size: 1.5rem;
}

.canvas-title {
  margin: 0;
  font-size: var(--text-xl);
  font-weight: 600;
  color: var(--color-text-primary);
  border: none;
  outline: none;
}

.canvas-title:empty::before {
  content: attr(data-placeholder);
  color: var(--color-text-tertiary);
}

.canvas-info {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.collab-status {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}

.collab-dot {
  width: 6px;
  height: 6px;
  background: var(--color-success);
  border-radius: 50%;
  animation: pulse 2s infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.5;
  }
}

.canvas-actions {
  display: flex;
  gap: var(--space-2);
}

.action-btn {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-3);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-secondary);
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-family: inherit;
  transition: all var(--transition-fast);
}

.action-btn:hover {
  color: var(--color-accent);
  border-color: var(--color-accent);
}

.canvas-body {
  position: relative;
  flex: 1;
  overflow: hidden;
}
</style>
