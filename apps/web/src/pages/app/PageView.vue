<script setup lang="ts">
import {
  ref,
  computed,
  onMounted,
  watch,
  onBeforeUnmount,
  onUnmounted,
  defineAsyncComponent,
} from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import type { Page } from '@librediary/shared';
import { usePagesStore, useSyncStore, useAuthStore } from '@/stores';
import { useCollaboration } from '@/composables';
import { ApiError } from '@/services/api';
import { useUploadsStore } from '@/stores/uploads';
import { useLocalPageCopy } from '@/composables/useLocalPageCopy';
import { viewEpoch } from '@/composables/viewEpoch';
import { TiptapEditor, AiBubbleMenu } from '@/components/editor';
import { useMarkdownExport } from '@/composables';
import { usePagePanels } from '@/composables/usePagePanels';
import { useTitleSave, blurIfFocused, titlePageId } from '@/composables/useTitleSave';
import { commentsService } from '@/services/comments.service';
import PageBreadcrumbs from '@/components/PageBreadcrumbs.vue';
import EmojiPicker from '@/components/EmojiPicker.vue';
import PageCoverImage from '@/components/PageCoverImage.vue';
import PageConnectionBanner from '@/components/PageConnectionBanner.vue';
import EditorSkeleton from '@/components/skeletons/EditorSkeleton.vue';
import { isOnlyInYjsState } from '@/utils/savedHtml';
import PageInfo from '@/components/PageInfo.vue';
import { formatEditedAt } from '@/utils/editedAt';
import PageBodyNotices from '@/components/PageBodyNotices.vue';
import { useHeldPageText } from '@/composables/useHeldPageText';
import type { BodyMode } from '@/components/PageBodyNotices.vue';
import { bodySavesSettled, queueBodySave } from '@/services/page-body';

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
// The stored htmlContent this load started from
let originalHtmlContent = '';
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

/**
 * How the editor was loaded. Null: no stored content has arrived, so there is
 * no editor and nothing may be saved. Only `edit` saves.
 */
const bodyMode = ref<BodyMode | null>(null);
// The pageId whose stored htmlContent the editor holds (null until fetched)
const htmlLoadedForPageId = ref<string | null>(null);
// Counts the loads, so that each one gets a new editor and its own draft
const loadCount = ref(0);
let draftId = '';
const { held, showHeld, clearHeld, dismissHeld, keepDraft } = useHeldPageText();
// The editor mounts only with stored content and the annotation document
const showEditor = computed(
  () => !!htmlLoadedForPageId.value && bodyMode.value !== 'locked' && isLocalLoaded.value
);
// Fallbacks the template would otherwise branch on
const coverUrl = computed(() => pagesStore.currentPage?.coverUrl ?? null);
const coverOrgId = computed(() => authStore.currentOrganizationId ?? '');
const editorOrgId = computed(() => authStore.currentOrganizationId ?? undefined);
const pageIcon = computed(() => pagesStore.currentPage?.icon ?? '📄');
const editorModeTitle = computed(() =>
  editorRef.value?.editorMode === 'markdown' ? 'Switch to WYSIWYG' : 'Switch to Markdown'
);
function toggleEditorMode() {
  editorRef.value?.toggleEditorMode();
}
function exportMarkdown() {
  downloadAsMarkdown(`${pageTitle.value || 'untitled'}.md`);
}
const editedLabel = computed(() => {
  const updatedAt = pagesStore.currentPage?.updatedAt;
  return updatedAt ? formatEditedAt(updatedAt) : null;
});
const isEncrypted = computed(() => !!authStore.currentOrganization?.isEncrypted);
const canUseAi = computed(() => !!editorRef.value?.editor && bodyMode.value === 'edit');

// Debounced saves
const { saveTitleLater, flushTitle } = useTitleSave();
const titleHeading = ref<HTMLElement | null>(null);
let contentSaveTimeout: ReturnType<typeof setTimeout> | null = null;

interface PendingBody {
  pageId: string;
  html: string;
  saved: () => void;
}
// The last edit the server does not have yet
let pending: PendingBody | null = null;

// Collaboration document name (orgId/pageId)
const documentName = computed(() => {
  const orgId = authStore.currentOrganizationId;
  return orgId ? `${orgId}/${props.pageId}` : null;
});

const { openLocalCopy } = useLocalPageCopy();

// Setup collaboration - pass reactive getters so connection updates when auth/pageId change
const { isConnected, connectionError, connectedUsers, ydoc, isLocalLoaded, sessionExpired } =
  useCollaboration({
    documentName: () => documentName.value,
    enabled: () => !!documentName.value,
    openLocal: openLocalCopy,
    onAuthenticationFailed: (reason) => {
      // An expired session keeps the editor and the local edits; a banner asks
      // the user to sign in again.
      if (sessionExpired.value) return;
      error.value = `Collaboration failed: ${reason}`;
      loading.value = false;
    },
  });

// The body is htmlContent, not the Yjs document. The local copy of the
// document holds the annotations, and may hold text that was never saved.
watch(
  () => [isLocalLoaded.value, loading.value, htmlLoadedForPageId.value, bodyMode.value] as const,
  ([localLoaded, isLoading]) => {
    if (!localLoaded || isLoading) return;
    const known = ['edit', 'unsupported', 'unconverted'].includes(bodyMode.value ?? '');
    void showHeld(props.pageId, ydoc.value, known ? originalHtmlContent : null);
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
  // A page that did not load only looks empty: never trash it
  if (htmlLoadedForPageId.value !== pageId) return;
  // Text held on this device belongs to the page
  if (held.value.length > 0) return;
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
  window.addEventListener('online', reloadWhenOnline);
  loadPage();
});

watch(
  () => props.pageId,
  (_newId, oldId) => {
    // A title typed just before the switch still belongs to the old page
    blurIfFocused(titleHeading.value);
    void flushTitle();
    // Flush pending content save — fire-and-forget so we don't block navigation
    void savePending();
    // Cleanup old page if it was empty — fire-and-forget
    if (oldId) {
      cleanupEmptyPage(oldId).catch(() => {});
    }
    // useCollaboration moves to the new document itself: a disconnect here
    // would cancel that connection.
    // Reset modification tracking and panel state for new page
    clearPageState();
    closePanels();
    loadPage();
  }
);

/**
 * Forget the page that was shown. A next page that fails to load must never
 * hold its title or content, or leaving would save them to that page. Call
 * after the old page's saves have read them.
 */
function clearPageState() {
  hasBeenModified.value = false;
  pageTitle.value = '';
  pageContent.value = '';
  originalHtmlContent = '';
  htmlLoadedForPageId.value = null;
  bodyMode.value = null;
  clearHeld();
}

/**
 * Send the pending edit now, to the page it was made on. A failure keeps it
 * pending (and its draft on the device), so that leaving tries again.
 */
async function savePending() {
  if (contentSaveTimeout) {
    clearTimeout(contentSaveTimeout);
    contentSaveTimeout = null;
  }
  const edit = pending;
  if (!edit) return;
  pending = null;
  const opId = `content-${edit.pageId}`;
  syncStore.markSaving(opId);
  try {
    await queueBodySave(edit.pageId, () =>
      pagesStore.updatePageData(edit.pageId, { htmlContent: edit.html })
    );
    edit.saved();
    useUploadsStore()
      .savedInPage(edit.html)
      .catch((error: unknown) => console.error('Failed to clear the uploaded images:', error));
    syncStore.markSaved(opId);
  } catch (e) {
    console.error('Failed to save content:', e);
    syncStore.markError(opId, 'Failed to save content');
    if (!pending && edit.pageId === htmlLoadedForPageId.value) pending = edit;
  }
}

const mountedEpoch = viewEpoch.value;

onBeforeUnmount(() => blurIfFocused(titleHeading.value));

onUnmounted(async () => {
  // A remount (after an unlock) shows the same page again: the user did not leave it
  const remounting = viewEpoch.value !== mountedEpoch;
  window.removeEventListener('online', reloadWhenOnline);
  // Send the pending title and content at once
  const titleSaved = flushTitle();
  await savePending();
  await titleSaved;

  if (remounting) return;

  // Cleanup empty page when leaving
  await cleanupEmptyPage(props.pageId);

  // Clear current page so header buttons hide on non-page routes
  pagesStore.setCurrentPage(null);
  closePanels();
});

async function loadPage() {
  const pageId = props.pageId;
  loading.value = true;
  error.value = null;
  hasBeenModified.value = false;
  htmlLoadedForPageId.value = null;
  bodyMode.value = null;
  const load = ++loadCount.value;
  const isStale = () => props.pageId !== pageId || loadCount.value !== load;
  // Not crypto.randomUUID(): a server on plain HTTP has no secure context
  draftId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  clearHeld();
  pagesStore.setCurrentPage(pageId);

  try {
    // The server must have the earlier edits before the page is read again. One
    // that fails now stays a draft on the device: this page is not loaded, so
    // it is never sent later over the stored text.
    void savePending();
    await bodySavesSettled(pageId);
    if (isStale()) return;
    const page = await pagesStore.fetchPage(pageId, { fresh: true });
    // The user moved to another page while this fetch ran: drop the result
    if (isStale()) return;
    applyLoadedPage(page, pageId, loadedMode(page, pageId));

    // Eagerly fetch comment count so the badge updates without opening the panel
    refreshCommentCount();

    // Expand ancestors in sidebar
    pagesStore.expandToPage(props.pageId);

    loading.value = false;
  } catch (e) {
    if (isStale()) return;
    handleLoadError(e);
  }
}

function loadedMode(page: Page, pageId: string): BodyMode {
  if (pagesStore.isCiphertext(pageId)) return 'locked';
  return isOnlyInYjsState(page) ? 'unconverted' : 'edit';
}

function applyLoadedPage(
  page: Pick<Page, 'title' | 'htmlContent'>,
  pageId: string,
  mode: BodyMode
) {
  // A locked workspace returns ciphertext: never show it, never save over it
  const html = mode === 'locked' ? '' : (page.htmlContent ?? '');
  pageTitle.value = page.title;
  pageContent.value = html;
  originalHtmlContent = html;
  bodyMode.value = mode;
  htmlLoadedForPageId.value = pageId;

  // Mark as modified if it already has content or a title (existing page)
  const hasContent =
    mode === 'locked' || mode === 'unconverted' || (!!html.trim() && html !== '<p></p>');
  const hasTitle = !!page.title && page.title !== 'Untitled';
  if (hasContent || hasTitle) hasBeenModified.value = true;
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
  loading.value = false;
  if (!(e instanceof ApiError && e.code === 'NETWORK_ERROR')) {
    error.value = 'Failed to load page';
    console.error(e);
    return;
  }
  const pageId = props.pageId;
  showCachedTitle(pageId);
  // Offline: the copy in memory may be out of date, so it is read-only
  const cached = pagesStore.hasPageContent(pageId) ? pagesStore.pages.get(pageId) : undefined;
  if (cached?.htmlContent && !pagesStore.isCiphertext(pageId)) {
    applyLoadedPage(cached, pageId, 'offline');
    return;
  }
  // A page in the tree keeps its header, so its title can still be changed
  if (pagesStore.pages.has(pageId)) {
    bodyMode.value = 'unavailable';
    return;
  }
  error.value = t('offline.pageUnavailable');
}

function reloadWhenOnline() {
  const offline = bodyMode.value === 'offline' || bodyMode.value === 'unavailable';
  if (offline || error.value) void loadPage();
}

function onUnsupportedContent() {
  bodyMode.value = 'unsupported';
}

function updateTitle(event: Event) {
  const target = event.target as HTMLHeadingElement;
  const newTitle = target.textContent?.trim() || 'Untitled';
  const pageId = titlePageId(target);
  pageTitle.value = newTitle;

  // Mark as modified if title changed to something meaningful
  if (newTitle && newTitle !== 'Untitled') {
    hasBeenModified.value = true;
  }

  saveTitleLater(pageId, newTitle);
}

function onContentUpdate(content: string) {
  // Only an editor loaded from the stored content of this page may save
  const pageId = htmlLoadedForPageId.value;
  if (bodyMode.value !== 'edit' || pageId !== props.pageId) return;
  pageContent.value = content;

  // Mark as modified if content is meaningful
  const hasContent =
    content && content.trim() && content !== '<p></p>' && content !== '<p><br></p>';
  if (!hasContent) return;
  hasBeenModified.value = true;

  // Save htmlContent via REST API (debounced)
  pending = { pageId, html: content, saved: keepDraft(pageId, draftId, content) };
  syncStore.startOperation(`content-${pageId}`, 'content');
  if (contentSaveTimeout) {
    clearTimeout(contentSaveTimeout);
  }
  contentSaveTimeout = setTimeout(() => void savePending(), 2000);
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
      <PageBodyNotices :mode="null" :held="held" @dismiss="dismissHeld" />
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
        :cover-url="coverUrl"
        :page-id="props.pageId"
        :org-id="coverOrgId"
        @update="loadPage"
      />

      <!-- Page Header -->
      <header class="page-header">
        <div class="icon-wrapper">
          <button class="page-icon-btn" title="Change icon" @click="toggleEmojiPicker">
            <span class="page-icon">{{ pageIcon }}</span>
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
          <h1
            ref="titleHeading"
            class="page-title"
            contenteditable="true"
            spellcheck="false"
            :data-page-id="props.pageId"
            @blur="updateTitle"
          >
            {{ pageTitle }}
          </h1>
          <PageInfo
            :edited="editedLabel"
            :editing="isConnected ? connectedUsers.length : null"
            :encrypted="isEncrypted"
          />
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
          <button class="action-btn" :title="editorModeTitle" @click="toggleEditorMode">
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
          <button class="action-btn" title="Export as Markdown" @click="exportMarkdown">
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

      <PageBodyNotices :mode="bodyMode" :held="held" @dismiss="dismissHeld" />

      <!-- Page Body -->
      <div class="page-body">
        <template v-if="showEditor">
          <TiptapEditor
            :key="loadCount"
            ref="editorRef"
            :model-value="pageContent"
            placeholder="Start writing, or press '/' for commands..."
            :editable="bodyMode === 'edit'"
            raw-read-only
            :annotation-doc="ydoc"
            :org-id="editorOrgId"
            :page-id="props.pageId"
            @update:model-value="onContentUpdate"
            @unsupported-content="onUnsupportedContent"
          />
          <AiBubbleMenu v-if="canUseAi" :editor="editorRef!.editor!" />
        </template>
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
  color: var(--color-on-accent);
  cursor: pointer;
  background: var(--color-accent-solid);
  border: none;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.error-retry:hover {
  background: var(--color-accent-solid-hover);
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
  color: var(--color-on-accent);
  background: var(--color-accent-solid);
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
