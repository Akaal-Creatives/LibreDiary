<script setup lang="ts">
import { ref, computed, onMounted, watch, onUnmounted, defineAsyncComponent } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import type * as Y from 'yjs';
import type { Page } from '@librediary/shared';
import { usePagesStore, useSyncStore, useAuthStore, useOfflineStore } from '@/stores';
import { useCollaboration } from '@/composables';
import { ApiError } from '@/services/api';
import { openCachedDoc } from '@/services/offline-cache';
import { workspaceCipher } from '@/composables/useWorkspaceCipher';
import { viewEpoch } from '@/composables/viewEpoch';
import { TiptapEditor, AiBubbleMenu } from '@/components/editor';
import { useMarkdownExport } from '@/composables';
import { usePagePanels } from '@/composables/usePagePanels';
import { commentsService } from '@/services/comments.service';
import PageBreadcrumbs from '@/components/PageBreadcrumbs.vue';
import EmojiPicker from '@/components/EmojiPicker.vue';
import PageCoverImage from '@/components/PageCoverImage.vue';
import PageConnectionBanner from '@/components/PageConnectionBanner.vue';
import EditorSkeleton from '@/components/skeletons/EditorSkeleton.vue';
import { seedYDocFromHtml, YJS_FIELD } from '@/utils/seedYDoc';

// Lazy-load heavy modals — loaded on-demand when opened
const ShareModal = defineAsyncComponent(() => import('@/components/ShareModal.vue'));
const VersionHistoryModal = defineAsyncComponent(
  () => import('@/components/VersionHistoryModal.vue')
);
const CommentsPanel = defineAsyncComponent(() => import('@/components/CommentsPanel.vue'));

const pagesStore = usePagesStore();
const syncStore = useSyncStore();
const authStore = useAuthStore();
const router = useRouter();
const { t } = useI18n();

const props = defineProps<{
  pageId: string;
}>();

const loading = ref(true);
const error = ref<string | null>(null);
const pageTitle = ref('');
const pageContent = ref('');
const showEmojiPicker = ref(false);
const {
  showShareModal,
  showVersionHistory,
  showCommentsPanel,
  commentCount,
  commentTarget,
  commentsVersion,
  openComments,
  closeComments,
  closeVersionHistory,
  closeShare,
  setCommentCount,
  closePanels,
} = usePagePanels();

// Ref to the TiptapEditor component
const editorRef = ref<InstanceType<typeof TiptapEditor> | null>(null);

// Markdown export/import
const { downloadAsMarkdown, importFromFile } = useMarkdownExport(() => editorRef.value?.editor);

// Track if page has been modified
const hasBeenModified = ref(false);

// Track if we've already inserted initial content (to avoid re-inserting on every sync)
const initialContentInserted = ref(false);

// Store the original htmlContent from the API for initial content insertion
// This is separate from pageContent which tracks live editor content
const originalHtmlContent = ref('');
// originalHtmlContent is the ciphertext of a page fetched while locked
let loadedLocked = false;
// The pageId whose htmlContent is in originalHtmlContent (null until fetched)
const htmlLoadedForPageId = ref<string | null>(null);

// Debounce timers for saving
let titleSaveTimeout: ReturnType<typeof setTimeout> | null = null;
let contentSaveTimeout: ReturnType<typeof setTimeout> | null = null;

// The page fetch failed with no network; the local copy may still hold the page
const pageFetchFailedOffline = ref(false);

// Collaboration document name (orgId/pageId)
const documentName = computed(() => {
  const orgId = authStore.currentOrganizationId;
  return orgId ? `${orgId}/${props.pageId}` : null;
});

// User info for collaboration cursors
const userName = computed(() => authStore.user?.name || authStore.user?.email || 'Anonymous');
const userColor = computed(() => {
  // Generate a consistent hex colour from user ID
  // y-prosemirror only supports 6-digit hex colours (#RRGGBB)
  if (!authStore.user?.id) return '#6B8F71';
  let hash = 0;
  for (let i = 0; i < authStore.user.id.length; i++) {
    hash = authStore.user.id.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash % 360);
  // Convert HSL (hue, 70% saturation, 50% lightness) to hex
  const s = 0.7,
    l = 0.5;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + hue / 30) % 12;
    const colour = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * colour)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
});

// Setup collaboration - pass reactive getters so connection updates when auth/pageId change
const {
  isConnected,
  isSynced,
  connectionError,
  connectedUsers,
  ydoc,
  provider,
  disconnect: disconnectCollaboration,
  isLocalLoaded,
  sessionExpired,
} = useCollaboration({
  documentName: () => documentName.value,
  enabled: () => !!documentName.value,
  openLocal: openLocalCopy,
  onSynced: () => {
    // Once synced, we can hide the loading state
    if (loading.value) {
      loading.value = false;
    }
  },
  onAuthenticationFailed: (reason) => {
    // An expired session keeps the editor and the local edits; a banner asks
    // the user to sign in again.
    if (sessionExpired.value) return;
    error.value = `Collaboration failed: ${reason}`;
    loading.value = false;
  },
});

/**
 * Seed the collaborative doc from htmlContent when the server has no Yjs
 * content for the page (yjsState is NULL or has no text). See GitHub #315.
 *
 * Sync, the page fetch and the editor can be ready in any order, so this runs
 * when the last of them is ready, and only once per page load. The seed uses
 * a fixed Yjs clientID per HTML, so two clients that seed at once do not
 * duplicate the content. The seeding client sends the update to the server,
 * which stores it as yjsState.
 */
watch(
  () =>
    [
      isLocalLoaded.value,
      isSynced.value,
      ydoc.value,
      editorRef.value?.editor,
      htmlLoadedForPageId.value,
    ] as const,
  ([localLoaded, synced, doc, editorInstance, loadedFor]) => {
    if (initialContentInserted.value) return;
    // The local copy must be in the doc first, or offline edits would be seeded over
    const ready = localLoaded && synced && loadedFor === props.pageId;
    if (!ready || !doc || !editorInstance) return;
    initialContentInserted.value = true;

    const html = originalHtmlContent.value;
    // A locked encrypted workspace returns ciphertext, not HTML: never seed it
    if (authStore.currentOrganization?.isEncrypted && !html.trimStart().startsWith('<')) return;

    seedYDocFromHtml(doc, editorInstance.schema, html);
  }
);

/**
 * Open the local copy of this page (offline editing). An encrypted workspace
 * keeps its copy encrypted with the workspace key (decision D1), so it has no
 * local copy while it is locked.
 */
async function openLocalCopy(doc: Y.Doc, docName: string) {
  const userId = authStore.user?.id;
  const org = authStore.currentOrganization;
  const [orgId, pageId] = docName.split('/');
  if (!userId || !orgId || !pageId || org?.id !== orgId) return null;

  // D1: an encrypted workspace keeps no local copy while it is locked.
  const cipher = org.isEncrypted ? await workspaceCipher(orgId) : null;
  if (org.isEncrypted && !cipher) return null;
  const copy = await openCachedDoc(doc, { userId, orgId, pageId, cipher });
  return useOfflineStore().refreshAfterClose(copy);
}

function hasLocalContent(doc: Y.Doc | null): boolean {
  return !!doc && doc.getXmlFragment(YJS_FIELD).length > 0;
}

// The local copy has content: show the editor now, without waiting for the
// server. Offline, a failed page fetch falls back to it as well.
watch(
  () => [isLocalLoaded.value, pageFetchFailedOffline.value] as const,
  ([localLoaded, fetchFailed]) => {
    if (!localLoaded) return;
    if (hasLocalContent(ydoc.value)) {
      loading.value = false;
    } else if (fetchFailed) {
      error.value = t('offline.pageUnavailable');
      loading.value = false;
    }
  }
);

/** The session expired: sign in again. Local edits stay and sync afterwards. */
function signInAgain() {
  authStore.expireSession();
  router.push({ name: 'login', query: { redirect: router.currentRoute.value.fullPath } });
}

/**
 * Check if the page is empty (untitled and no content)
 */
function isPageEmpty(): boolean {
  const title = pageTitle.value.trim();
  const content = pageContent.value.trim();

  // Page is empty if title is "Untitled" (or empty) AND content is empty or just whitespace/empty tags
  const isUntitled = !title || title === 'Untitled';
  const hasNoContent = !content || content === '<p></p>' || content === '<p><br></p>';

  return isUntitled && hasNoContent;
}

/**
 * Clean up empty page when navigating away
 */
function refreshCommentCount() {
  const orgId = authStore.currentOrganizationId;
  if (!orgId) return;
  commentsService
    .getCommentCount(orgId, props.pageId)
    .then((count) => setCommentCount(count))
    .catch(() => setCommentCount(0));
}

// A comment on a PDF page changes the page total too
watch(commentsVersion, refreshCommentCount);

async function cleanupEmptyPage(pageId: string) {
  // Only delete if the page was never meaningfully modified
  if (!hasBeenModified.value && isPageEmpty()) {
    try {
      await pagesStore.trashPage(pageId);
    } catch (e) {
      // Silently fail - page might already be deleted
      console.debug('Failed to cleanup empty page:', e);
    }
  }
}

onMounted(() => {
  loadPage();
});

watch(
  () => props.pageId,
  (_newId, oldId) => {
    // Flush pending content save — fire-and-forget so we don't block navigation
    if (contentSaveTimeout) {
      clearTimeout(contentSaveTimeout);
      contentSaveTimeout = null;
    }
    if (oldId) void flushContent(oldId);
    // Cleanup old page if it was empty — fire-and-forget
    if (oldId) {
      cleanupEmptyPage(oldId).catch(() => {});
    }
    // Disconnect from old collaboration
    disconnectCollaboration();
    // Reset modification tracking and panel state for new page
    hasBeenModified.value = false;
    closePanels();
    loadPage();
  }
);

/** Saving the ciphertext of a locked fetch would encrypt it a second time. */
function isUntouchedCiphertext(): boolean {
  return loadedLocked && pageContent.value === originalHtmlContent.value;
}

/** Save pending content before the user leaves the page or the view goes away. */
async function flushContent(pageId: string) {
  const content = pageContent.value;
  if (!hasBeenModified.value || !content.trim()) return;
  if (content === '<p></p>' || content === '<p><br></p>') return;
  if (isUntouchedCiphertext()) return;
  try {
    await pagesStore.updatePageData(pageId, { htmlContent: content });
  } catch (e) {
    console.error('Failed to flush content save:', e);
  }
}

const mountedEpoch = viewEpoch.value;

onUnmounted(async () => {
  // A remount (after an unlock) shows the same page again: the user did not leave it
  const remounting = viewEpoch.value !== mountedEpoch;
  // Clear any pending save timeouts
  if (titleSaveTimeout) {
    clearTimeout(titleSaveTimeout);
  }
  if (contentSaveTimeout) {
    clearTimeout(contentSaveTimeout);
  }

  await flushContent(props.pageId);

  if (remounting) return;

  // Cleanup empty page when leaving
  await cleanupEmptyPage(props.pageId);

  // Clear current page so header buttons hide on non-page routes
  pagesStore.setCurrentPage(null);
  closePanels();
});

async function loadPage() {
  loading.value = true;
  error.value = null;
  hasBeenModified.value = false;
  initialContentInserted.value = false; // Reset for new page
  htmlLoadedForPageId.value = null;
  pageFetchFailedOffline.value = false;
  const pageId = props.pageId;
  pagesStore.setCurrentPage(pageId);

  try {
    const page = await pagesStore.fetchPage(pageId);
    // The user moved to another page while this fetch ran: drop the result
    if (props.pageId !== pageId) return;
    applyLoadedPage(page, pageId);

    // Eagerly fetch comment count so the badge updates without opening the panel
    refreshCommentCount();

    // Expand ancestors in sidebar
    pagesStore.expandToPage(props.pageId);

    showContentWhenReady();
  } catch (e) {
    if (props.pageId !== pageId) return;
    handleLoadError(e);
  }
}

function applyLoadedPage(page: Pick<Page, 'title' | 'htmlContent'>, pageId: string) {
  const html = page.htmlContent || '';
  pageTitle.value = page.title;
  pageContent.value = html;
  // Store original htmlContent separately - this won't be overwritten by editor updates
  originalHtmlContent.value = html;
  loadedLocked = pagesStore.isCiphertext(pageId);
  htmlLoadedForPageId.value = pageId;

  // Mark as modified if it already has content or a title (existing page)
  const hasContent = !!html.trim() && html !== '<p></p>';
  const hasTitle = !!page.title && page.title !== 'Untitled';
  if (hasContent || hasTitle) hasBeenModified.value = true;
}

function showContentWhenReady() {
  // Cached page, or already synced, or a local copy: show content immediately
  const ready =
    pagesStore.hasPageContent(props.pageId) || isSynced.value || hasLocalContent(ydoc.value);
  if (ready) {
    loading.value = false;
    return;
  }
  // First visit — wait for collaboration sync with timeout
  setTimeout(() => {
    if (loading.value) {
      console.warn('Collaboration sync timeout - showing editor anyway');
      loading.value = false;
    }
  }, 5000);
}

/**
 * Offline: take the title from the cached page tree. Only the title: the
 * htmlContent seed must not run from a cache load (the body is the local copy).
 */
function showCachedTitle(pageId: string) {
  const cached = pagesStore.pages.get(pageId);
  if (!cached) return;
  pageTitle.value = cached.title;
  // An existing page: never trash it as an empty page on leave.
  hasBeenModified.value = true;
}

function handleLoadError(e: unknown) {
  if (e instanceof ApiError && e.code === 'NETWORK_ERROR') {
    // Offline: the watch on the local copy shows it, or reports that the
    // page is not available offline.
    pageFetchFailedOffline.value = true;
    showCachedTitle(props.pageId);
    return;
  }
  error.value = 'Failed to load page';
  console.error(e);
  loading.value = false;
}

function updateTitle(event: Event) {
  const target = event.target as HTMLHeadingElement;
  const newTitle = target.textContent?.trim() || 'Untitled';
  pageTitle.value = newTitle;

  // Mark as modified if title changed to something meaningful
  if (newTitle && newTitle !== 'Untitled') {
    hasBeenModified.value = true;
  }

  const opId = `title-${props.pageId}`;
  syncStore.startOperation(opId, 'title');

  // Debounce save
  if (titleSaveTimeout) {
    clearTimeout(titleSaveTimeout);
  }

  titleSaveTimeout = setTimeout(async () => {
    syncStore.markSaving(opId);
    try {
      await pagesStore.updatePageData(props.pageId, { title: newTitle });
      syncStore.markSaved(opId);
    } catch (e) {
      console.error('Failed to save title:', e);
      syncStore.markError(opId, 'Failed to save title');
    }
  }, 500);
}

function onContentUpdate(content: string) {
  pageContent.value = content;

  // Mark as modified if content is meaningful
  const hasContent =
    content && content.trim() && content !== '<p></p>' && content !== '<p><br></p>';
  if (hasContent) {
    hasBeenModified.value = true;
  }

  // Save htmlContent via REST API (debounced).
  // In collaborative mode yjsState is the primary save mechanism,
  // but persisting htmlContent ensures content survives WebSocket failures.
  if (hasContent) {
    const opId = `content-${props.pageId}`;
    syncStore.startOperation(opId, 'content');

    if (contentSaveTimeout) {
      clearTimeout(contentSaveTimeout);
    }

    contentSaveTimeout = setTimeout(async () => {
      syncStore.markSaving(opId);
      try {
        await pagesStore.updatePageData(props.pageId, { htmlContent: content });
        syncStore.markSaved(opId);
      } catch (e) {
        console.error('Failed to save content:', e);
        syncStore.markError(opId, 'Failed to save content');
      }
    }, 2000);
  }
}

async function selectIcon(icon: string | null) {
  showEmojiPicker.value = false;
  try {
    await pagesStore.updatePageData(props.pageId, { icon });
  } catch (e) {
    console.error('Failed to save icon:', e);
  }
}

function toggleEmojiPicker() {
  showEmojiPicker.value = !showEmojiPicker.value;
}

function formatDate(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diff = now.getTime() - date.getTime();

  // Less than a minute
  if (diff < 60000) {
    return 'just now';
  }

  // Less than an hour
  if (diff < 3600000) {
    const minutes = Math.floor(diff / 60000);
    return `${minutes} minute${minutes > 1 ? 's' : ''} ago`;
  }

  // Less than a day
  if (diff < 86400000) {
    const hours = Math.floor(diff / 3600000);
    return `${hours} hour${hours > 1 ? 's' : ''} ago`;
  }

  // Format as date
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}
</script>

<template>
  <div class="page-view">
    <!-- Breadcrumbs -->
    <div class="page-breadcrumbs">
      <PageBreadcrumbs />
    </div>

    <!-- Loading State -->
    <div v-if="loading" class="page-loading">
      <EditorSkeleton />
    </div>

    <!-- Error State -->
    <div v-else-if="error" class="page-error">
      <svg width="48" height="48" viewBox="0 0 48 48" fill="none" class="error-icon">
        <circle cx="24" cy="24" r="20" stroke="currentColor" stroke-width="2" />
        <path d="M24 14V26" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        <circle cx="24" cy="32" r="2" fill="currentColor" />
      </svg>
      <h2 class="error-title">{{ error }}</h2>
      <button class="error-retry" @click="loadPage">Try again</button>
    </div>

    <!-- Page Content -->
    <div v-else class="page-content">
      <!-- Connection Status -->
      <PageConnectionBanner
        :session-expired="sessionExpired"
        :connection-error="connectionError"
        @sign-in="signInAgain"
      />

      <!-- Cover Image -->
      <PageCoverImage
        :cover-url="pagesStore.currentPage?.coverUrl ?? null"
        :page-id="props.pageId"
        :org-id="authStore.currentOrganizationId ?? ''"
        @update="loadPage"
      />

      <!-- Page Header -->
      <header class="page-header">
        <div class="icon-wrapper">
          <button class="page-icon-btn" title="Change icon" @click="toggleEmojiPicker">
            <span class="page-icon">{{ pagesStore.currentPage?.icon ?? '📄' }}</span>
          </button>
          <div v-if="showEmojiPicker" class="emoji-picker-wrapper">
            <EmojiPicker
              :model-value="pagesStore.currentPage?.icon"
              @update:model-value="selectIcon"
              @close="showEmojiPicker = false"
            />
          </div>
        </div>
        <div class="page-meta">
          <h1 class="page-title" contenteditable="true" spellcheck="false" @blur="updateTitle">
            {{ pageTitle }}
          </h1>
          <div class="page-info">
            <span v-if="pagesStore.currentPage?.updatedAt" class="info-item">
              Edited {{ formatDate(pagesStore.currentPage.updatedAt) }}
            </span>
            <!-- Collaboration status -->
            <span v-if="isConnected" class="info-item collab-status">
              <span class="collab-dot"></span>
              {{ connectedUsers.length }} editing
            </span>
            <!-- E2EE badge -->
            <span
              v-if="authStore.currentOrganization?.isEncrypted"
              class="info-item encrypted-badge"
              title="End-to-end encrypted"
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <rect
                  x="2.5"
                  y="5.5"
                  width="7"
                  height="5"
                  rx="1"
                  stroke="currentColor"
                  stroke-width="1"
                />
                <path
                  d="M4 5.5V4a2 2 0 0 1 4 0v1.5"
                  stroke="currentColor"
                  stroke-width="1"
                  stroke-linecap="round"
                />
              </svg>
              Encrypted
            </span>
          </div>
        </div>
        <div class="header-actions">
          <button
            class="action-btn comments-btn"
            :class="{ 'has-comments': commentCount > 0 }"
            title="Comments"
            @click="openComments"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M15.75 9C15.75 12.7279 12.7279 15.75 9 15.75C7.83594 15.75 6.74219 15.4688 5.78125 14.9609L2.25 15.75L3.03906 12.2188C2.53125 11.2578 2.25 10.1641 2.25 9C2.25 5.27208 5.27208 2.25 9 2.25C12.7279 2.25 15.75 5.27208 15.75 9Z"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span v-if="commentCount > 0" class="comment-badge">{{ commentCount }}</span>
          </button>
          <button class="action-btn" title="Version history" @click="showVersionHistory = true">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <circle cx="9" cy="9" r="6.5" stroke="currentColor" stroke-width="1.5" />
              <path
                d="M9 5V9L11.5 10.5"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button
            class="action-btn"
            :title="
              editorRef?.editorMode === 'markdown' ? 'Switch to WYSIWYG' : 'Switch to Markdown'
            "
            @click="editorRef?.toggleEditorMode()"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <rect
                x="2"
                y="3"
                width="14"
                height="12"
                rx="2"
                stroke="currentColor"
                stroke-width="1.5"
              />
              <path
                d="M5 12V6l2.5 3L10 6v6M12.5 9.5L14 8v4"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button
            class="action-btn"
            title="Export as Markdown"
            @click="downloadAsMarkdown(`${pageTitle || 'untitled'}.md`)"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M9 2.25v9M5.25 7.5L9 11.25l3.75-3.75M3 12.75v1.5a1.5 1.5 0 001.5 1.5h9a1.5 1.5 0 001.5-1.5v-1.5"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button class="action-btn" title="Import Markdown" @click="importFromFile">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M9 11.25v-9M12.75 6L9 2.25 5.25 6M3 12.75v1.5a1.5 1.5 0 001.5 1.5h9a1.5 1.5 0 001.5-1.5v-1.5"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button class="action-btn share-btn" title="Share page" @click="showShareModal = true">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <circle cx="14" cy="4" r="2.5" stroke="currentColor" stroke-width="1.5" />
              <circle cx="14" cy="14" r="2.5" stroke="currentColor" stroke-width="1.5" />
              <circle cx="4" cy="9" r="2.5" stroke="currentColor" stroke-width="1.5" />
              <path
                d="M6.5 7.5L11.5 5M6.5 10.5L11.5 13"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
            <span>Share</span>
          </button>
        </div>
      </header>

      <!-- Page Body -->
      <div class="page-body">
        <TiptapEditor
          ref="editorRef"
          v-model="pageContent"
          placeholder="Start writing, or press '/' for commands..."
          :collaborative="!!documentName"
          :ydoc="ydoc"
          :provider="provider"
          :provider-synced="isSynced"
          :user-name="userName"
          :user-color="userColor"
          :org-id="authStore.currentOrganizationId ?? undefined"
          :page-id="props.pageId"
          @update:model-value="onContentUpdate"
        />
        <AiBubbleMenu v-if="editorRef?.editor" :editor="editorRef.editor" />
      </div>
    </div>

    <!-- Share Modal -->
    <ShareModal
      :page-id="props.pageId"
      :page-title="pageTitle"
      :is-open="showShareModal"
      @close="closeShare"
      @update="loadPage"
    />

    <!-- Version History Modal -->
    <VersionHistoryModal
      :page-id="props.pageId"
      :page-title="pageTitle"
      :is-open="showVersionHistory"
      @close="closeVersionHistory"
      @restored="loadPage"
    />

    <!-- Comments Panel -->
    <CommentsPanel
      :page-id="props.pageId"
      :is-open="showCommentsPanel"
      :pdf-target="commentTarget"
      @close="closeComments"
      @comment-count-change="(count) => setCommentCount(count)"
    />
  </div>
</template>

<style scoped>
.page-view {
  max-width: 800px;
  margin: 0 auto;
  padding: var(--space-4) 0;
}

/* Breadcrumbs */
.page-breadcrumbs {
  margin-bottom: var(--space-4);
  padding: 0 var(--space-4);
}

/* Loading State */
.page-loading {
  padding: var(--space-4);
}

/* Error State */
.page-error {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  align-items: center;
  justify-content: center;
  padding: var(--space-20);
  text-align: center;
}

.error-icon {
  color: var(--color-error);
  opacity: 0.5;
}

.error-title {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--color-text-primary);
}

.error-retry {
  padding: var(--space-2) var(--space-4);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-inverse);
  cursor: pointer;
  background: var(--color-accent);
  border: none;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.error-retry:hover {
  background: var(--color-accent-hover);
}

/* Page Header */
.page-header {
  display: flex;
  gap: var(--space-4);
  align-items: flex-start;
  margin-bottom: var(--space-8);
  padding: 0 var(--space-4) var(--space-6);
  border-bottom: 1px solid var(--color-border);
}

.header-actions {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  align-self: center;
}

.action-btn {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  justify-content: center;
  padding: var(--space-2);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-secondary);
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.action-btn:hover {
  color: var(--color-accent);
  background: rgba(107, 143, 113, 0.05);
  border-color: var(--color-accent);
}

.action-btn.share-btn {
  padding: var(--space-2) var(--space-3);
}

.action-btn.comments-btn {
  position: relative;
}

.action-btn.comments-btn.has-comments {
  color: var(--color-accent);
}

.comment-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  font-size: 10px;
  font-weight: 600;
  color: white;
  background: var(--color-accent);
  border-radius: 8px;
}

.icon-wrapper {
  position: relative;
}

.page-icon-btn {
  flex-shrink: 0;
  padding: var(--space-2);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-lg);
  transition: all var(--transition-fast);
}

.page-icon-btn:hover {
  background: var(--color-hover);
}

.page-icon {
  font-size: 3rem;
  line-height: 1;
}

.emoji-picker-wrapper {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 100;
  margin-top: var(--space-2);
}

.page-meta {
  flex: 1;
  min-width: 0;
  padding-top: var(--space-2);
}

.page-title {
  margin: 0 0 var(--space-2);
  padding: 0;
  font-size: var(--text-4xl);
  font-weight: 700;
  line-height: 1.2;
  color: var(--color-text-primary);
  letter-spacing: -0.02em;
  border: none;
  outline: none;
}

.page-title:empty::before {
  color: var(--color-text-tertiary);
  content: 'Untitled';
}

.page-title:focus {
  outline: none;
}

.page-info {
  display: flex;
  gap: var(--space-4);
  align-items: center;
}

.info-item {
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}

.collab-status {
  display: flex;
  gap: var(--space-1);
  align-items: center;
}

.encrypted-badge {
  display: flex;
  gap: 3px;
  align-items: center;
  color: #7c6bc4;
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

/* Page Body */
.page-body {
  min-height: 400px;
  padding: 0 var(--space-4);
}

/* Mobile responsive */
@media (max-width: 767px) {
  .page-header {
    flex-wrap: wrap;
  }

  .page-meta {
    flex-basis: calc(100% - 72px);
    min-width: 0;
  }

  .page-title {
    font-size: var(--text-2xl);
  }

  .page-icon {
    font-size: 2rem;
  }

  .header-actions {
    flex-basis: 100%;
    flex-wrap: wrap;
    padding-top: var(--space-2);
  }
}
</style>
