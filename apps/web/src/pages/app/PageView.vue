<script setup lang="ts">
import {
  ref,
  computed,
  onMounted,
  watch,
  onBeforeUnmount,
  onUnmounted,
  defineAsyncComponent,
  nextTick,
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
import PageIconButton from '@/components/PageIconButton.vue';
import PageCoverImage from '@/components/PageCoverImage.vue';
import PageConnectionBanner from '@/components/PageConnectionBanner.vue';
import EditorSkeleton from '@/components/skeletons/EditorSkeleton.vue';
import { isOnlyInYjsState } from '@/utils/savedHtml';
import PageInfo from '@/components/PageInfo.vue';
import { formatEditedAt } from '@/utils/editedAt';
import PageBodyNotices from '@/components/PageBodyNotices.vue';
import PageChoice from '@/components/PageChoice.vue';
import HeldCopyPrompts from '@/components/HeldCopyPrompts.vue';
import type { LivePage } from '@/services/saved-copy';
import { useHeldCopies } from '@/composables/useHeldCopies';
import { blockEntriesOfDocument } from '@/services/content-merge';
import { useIncomingCopies } from '@/composables/useIncomingCopies';
import { useOfflineMerge } from '@/composables/useOfflineMerge';
import { baseAllowsEditing } from '@/services/offline-base';
import { hasLocalCopy } from '@/services/local-ydoc';
import { useHeldPageText } from '@/composables/useHeldPageText';
import { isIncomingCopyStored, isReadOnlyRefusal, isStaleBodyRefusal } from '@/utils/readOnly';
import { useToast } from '@/composables/useToast';
import { useStateConversion } from '@/composables/useStateConversion';
import { usePageSync } from '@/composables/usePageSync';
import { useSealedSync } from '@/composables/useSealedSync';
import SealedSyncNotices from '@/components/SealedSyncNotices.vue';
import { copyLineage, syncFormatOf } from '@/services/sync-format';
import { useDerivedSave } from '@/composables/useDerivedSave';
import { isGateRefusal } from '@/composables/useCollaboration';
import { caretColour } from '@/utils/caretColour';
import { adoptOnOpen, isAdoptionOff } from '@/services/page-adoption';
import { useDeviceCopy } from '@/composables/useDeviceCopy';
import { currentWorkspaceKey, workspaceKey } from '@/composables/useWorkspaceCipher';
import { localCopyOwner } from '@/composables/localCopyOwner';
import type { BodyMode } from '@/components/PageBodyNotices.vue';
import { bodySavesSettled, queueBodySave, saveFromBase, type BodyBase } from '@/services/page-body';
import { isRateLimited } from '@/services/offline-errors';
import { retryDelayMs } from '@/services/retry-backoff';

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
// False when the server says this member can only view the loaded page
const pageCanEdit = ref(true);
// The pageId whose stored htmlContent the editor holds (null until fetched)
const htmlLoadedForPageId = ref<string | null>(null);
// Counts the loads, so that each one gets a new editor and its own draft
const loadCount = ref(0);
let draftId = '';
const { held, showHeld, clearHeld, dismissHeld, keepDraft } = useHeldPageText();
const deviceCopy = useDeviceCopy();
// The page is being compared and made live: nothing may be typed meanwhile
const adopting = ref(false);
// A live page opened with no network, from the copy on this device: it can be edited
const offlineEdit = ref(false);
// The state of the loaded page. Only a page that is not live is adopted
let loadedSyncState: Page['syncState'] = 'LEGACY';
// The same, for the notice and the compare screen: what the page was when it was read
const choiceState = ref<NonNullable<Page['syncState']>>('LEGACY');
const choiceHtml = ref('');
const choiceRevision = ref(0);
let loadedPageType: Page['type'] = 'document';
// One attempt for each visit of a page: a conflict fetches the page, never loops
let adoptionAttemptedFor: string | null = null;
// The load whose held text was looked at: adoption waits for it
const heldSettledLoad = ref(0);
// The editor mounts only with stored content and the annotation document
const showEditor = computed(
  () => !!htmlLoadedForPageId.value && bodyMode.value !== 'locked' && isLocalLoaded.value
);
// Fallbacks the template would otherwise branch on
const coverUrl = computed(() => pagesStore.currentPage?.coverUrl ?? null);
const coverOrgId = computed(() => authStore.currentOrganizationId ?? '');
const editorOrgId = computed(() => authStore.currentOrganizationId ?? undefined);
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
const canUseAi = computed(() => !!editorRef.value?.editor && bodyEditable.value);

// Debounced saves
const { saveTitleLater, flushTitle } = useTitleSave(markReadOnly);
const titleHeading = ref<HTMLElement | null>(null);
let contentSaveTimeout: ReturnType<typeof setTimeout> | null = null;

interface PendingBody {
  pageId: string;
  html: string;
  base: BodyBase;
  saved: () => void;
}
// The revision the loaded text came from. Held here, not in the pages store,
// whose copy can move on while the editor keeps the older text
let bodyBase: BodyBase = { revision: 0, stale: false };
// The user left this view: a refusal can only be reported by a toast
let left = false;
/** This view is gone, also when it is mounted again: it must send nothing later. */
let unmounted = false;
// The last edit the server does not have yet
let pending: PendingBody | null = null;

// Name of the local copy (orgId/pageId). The server's name adds the lineage
const documentName = computed(() => {
  const orgId = authStore.currentOrganizationId;
  return orgId ? `${orgId}/${props.pageId}` : null;
});

const { openLocalCopy } = useLocalPageCopy();

/** The Yjs history of a live page, from the page that the store holds. */
function cachedLineage(pageId: string): string | null {
  const cached = pagesStore.pages.get(pageId);
  return cached?.syncState === 'SYNCED' ? (cached.yjsLineage ?? null) : null;
}

// Only a page that the server marks SYNCED gets a provider
const pageSync = usePageSync(() => props.pageId, {
  reload: () => void loadPage(),
  outdated: () => {
    bodyMode.value = 'outdated';
  },
});

// An end-to-end encrypted workspace whose pages sync as sealed entries
const sealed = useSealedSync({
  canWrite: () => (htmlLoadedForPageId.value === props.pageId ? canEdit.value : null),
  onLocked: () => forgetReadableText(),
});

/** The keys went: the view keeps no readable text of the page. */
function forgetReadableText() {
  if (contentSaveTimeout) clearTimeout(contentSaveTimeout);
  contentSaveTimeout = null;
  derivedSave.drop();
  offlineMerge.forget();
  heldCopies.reset();
  incomingCopies.reset();
  clearHeld();
  pageContent.value = '';
  originalHtmlContent = '';
  choiceHtml.value = '';
  htmlLoadedForPageId.value = null;
  offlineEdit.value = false;
  bodyMode.value = 'locked';
}

// The check of the edits that this device made while it was disconnected, before the provider
// meets the working document. Its steps read the collaboration through `collab`, set just below
const offlineMerge = useOfflineMerge({
  pageId: () => props.pageId,
  lineage: () => pageSync.lineage.value,
  ydoc: () => collab.ydoc.value,
  editor: () => editorRef.value?.editor ?? null,
  canEdit: () => canEdit.value,
  isConnected: () => collab.isConnected.value,
  isSynced: () => collab.isSynced.value,
  unsyncedChanges: () =>
    sealed.session.value?.unsyncedCount ?? collab.provider.value?.unsyncedChanges ?? 1,
  session: () => sealed.session.value,
  hold: () => collab.holdProvider(),
  retry: () => collab.retryGate(),
  nameRefused: (reason) => collab.nameRefused(reason),
  close: () => {
    // The next document is empty until it syncs: a check of it now would take the page for deleted
    bodySynced.value = false;
    return collab.disconnect();
  },
  open: () => collab.connect(),
  sessionExpired: (expired) => {
    collab.sessionExpired.value = expired;
  },
});

// Setup collaboration - pass reactive getters so connection updates when auth/pageId change
const collab = useCollaboration({
  documentName: () => documentName.value,
  enabled: () => !!documentName.value,
  syncLineage: () => pageSync.lineage.value,
  // Offline, or before the fetch: the copy of the history that the cached page names
  localLineage: () => cachedLineage(props.pageId),
  openLocal: openLocalCopy,
  sealed: sealed.sync,
  gate: (request) => offlineMerge.gate(request),
  onConnect: () => offlineMerge.connected(),
  onDisconnect: () => offlineMerge.disconnected(),
  onUnsyncedChanges: () => offlineMerge.maybeKeepBase(),
  onSynced: () => {
    pageSync.forgetRefusal();
    offlineMerge.synced();
  },
  onServerReset: () => pageSync.closedByServer(),
  onStateless: (payload) => onServerMessage(payload),
  onAuthenticationFailed: (reason) => {
    // An expired session keeps the editor and the local edits; a banner asks
    // the user to sign in again.
    if (sessionExpired.value) return;
    if (isGateRefusal(reason)) return pageSync.refused();
    error.value = `Collaboration failed: ${reason}`;
    loading.value = false;
  },
});
const {
  isConnected,
  isSynced,
  isReadOnly,
  connectionError,
  connectedUsers,
  ydoc,
  provider,
  isLocalLoaded,
  sessionExpired,
} = collab;

// The body of a SYNCED page is the Yjs document, and nothing saves it over REST
const collaborative = computed(() => !!pageSync.lineage.value && bodyMode.value === 'edit');
// Read-only until the first sync: before it the document may be incomplete
const bodySynced = ref(false);
watch(
  isSynced,
  (synced) => {
    if (synced) bodySynced.value = true;
  },
  { immediate: true }
);
// The saved copy of a SYNCED page: the editor derives it from the shared document
const derivedSave = useDerivedSave({
  readOnly: (pageId) => markReadOnly(pageId),
  notSynced: () => pageSync.closedByServer(),
});
// A copy made while the connection was down can go when the sync is back
watch(isSynced, (synced) => {
  if (synced) derivedSave.allowSend();
});
// The page response decides; the scope of the provider is a second source
/** Send text that was typed a moment ago, before the copies are read. */
async function settleBodySaves(): Promise<void> {
  await bodySavesSettled(props.pageId);
}

/** The page is live after a choice: read it again, and put the focus on its title. */
async function afterChoice() {
  await loadPage();
  await nextTick();
  titleHeading.value?.focus();
}

const canEdit = computed(() => pageCanEdit.value && !isReadOnly.value);
// Text and marks that only this device holds, and text that an outside client sent, for a live page
const heldCopies = useHeldCopies({
  pageId: () => props.pageId,
  editor: () => editorRef.value?.editor ?? null,
  liveDoc: () => ydoc.value,
  revision: () => choiceRevision.value,
  canEdit: () => canEdit.value,
});
/**
 * The server told everyone who has this page open that text waits for a member, or that a
 * member's right to edit changed. Both are read again from the server.
 */
function onServerMessage(payload: string) {
  if (payload.includes('incoming-copy') && canEdit.value && bodySynced.value) {
    void incomingCopies
      .scan()
      .catch((error: unknown) => console.warn('Failed to read text sent to the page:', error));
  }
  if (payload.includes('access-changed')) {
    pagesStore
      .fetchPage(props.pageId, { fresh: true })
      .then((page) => {
        if (page.id === props.pageId) pageCanEdit.value = page.canEdit !== false;
      })
      .catch((error: unknown) => console.warn('Failed to read the new access to the page:', error));
  }
}

/** The live page, when a saved copy can be brought back into it: synced and editable. */
function liveForRestore(): LivePage | null {
  const editor = editorRef.value?.editor;
  const doc = ydoc.value;
  const orgId = authStore.currentOrganizationId;
  if (!editor || !doc || !orgId || !collaborative.value || !canEdit.value || !bodySynced.value) {
    return null;
  }
  const pageId = props.pageId;
  return {
    orgId,
    pageId,
    editor,
    doc,
    current: () =>
      props.pageId === pageId && ydoc.value === doc && editorRef.value?.editor === editor,
  };
}

/** The text of the page as it is now, as blocks. */
function blockEntriesOfEditor() {
  const editor = editorRef.value?.editor;
  return editor ? blockEntriesOfDocument(editor.state.doc) : [];
}
const incomingCopies = useIncomingCopies({
  pageId: () => props.pageId,
  editor: () => editorRef.value?.editor ?? null,
});
const allPrompts = computed(() => [
  ...heldCopies.prompts.value,
  ...incomingCopies.prompts.value,
  ...offlineMerge.prompts.value,
]);
const allViewOnly = computed(() => [...heldCopies.viewOnly.value, ...offlineMerge.viewOnly.value]);
// The compare screen is for a member who can edit a page on the saved-text path
const canChoose = computed(
  () => canEdit.value && bodyMode.value === 'edit' && !collaborative.value
);
const choiceSchema = computed(() => editorRef.value?.editor?.schema ?? null);
const bodyEditable = computed(
  () =>
    bodyMode.value === 'edit' &&
    canEdit.value &&
    !adopting.value &&
    !sealed.finishing.value &&
    !offlineMerge.keeping.value &&
    (!collaborative.value || bodySynced.value || offlineEdit.value)
);
const caretName = computed(() => authStore.user?.name || authStore.user?.email);
const caretTint = computed(() => caretColour(authStore.user?.id ?? ''));

const editorKey = computed(() => `${collaborative.value ? 'sync' : 'saved'}-${loadCount.value}`);
/** Where the editor takes its body from: the Yjs document, or the saved text. */
const bodySource = computed(() =>
  collaborative.value
    ? {
        collaborative: true,
        ydoc: ydoc.value,
        provider: provider.value,
        providerSynced: isSynced.value,
        userName: caretName.value,
        userColor: caretTint.value,
      }
    : { modelValue: pageContent.value, rawReadOnly: true, annotationDoc: ydoc.value }
);

/** The device copy to look for unsaved text in. A synced body is that text. */
const deviceDoc = () => (collaborative.value ? null : ydoc.value);

// The body is htmlContent, not the Yjs document. The local copy of the document holds the
// annotations, and may hold text that was never saved. A live page has a copy of its own
// history: the copy of before is read on a detached document, never loaded into it.
watch(
  () => [isLocalLoaded.value, loading.value, htmlLoadedForPageId.value, bodyMode.value] as const,
  async ([localLoaded, isLoading]) => {
    if (!localLoaded || isLoading) return;
    const load = loadCount.value;
    const known = ['edit', 'unsupported', 'unconverted'].includes(bodyMode.value ?? '');
    await showDeviceText(props.pageId, known ? originalHtmlContent : null).catch((error: unknown) =>
      console.warn('Failed to look at the copy on this device:', error)
    );
    if (load === loadCount.value) heldSettledLoad.value = load;
  }
);

async function showDeviceText(pageId: string, savedHtml: string | null) {
  // A live page offers its held copies in the compare screen (useHeldCopies)
  if (loadedSyncState === 'SYNCED') return;
  await showHeld(pageId, ydoc.value, savedHtml);
  // The copy is the only place that holds this text: the cache limit must not delete it
  if (savedHtml !== null) {
    const holding = held.value.some((entry) => entry.draftId === null);
    void deviceCopy.markHolding(pageId, holding).catch(() => undefined);
  }
}

// A live page that has synced and has its editor: look at what only this device holds, and at
// text that an outside client sent. Both are offered in the compare screen, never applied alone.
watch(
  () =>
    [
      collaborative.value,
      bodySynced.value,
      editorRef.value?.editor,
      canEdit.value,
      isLocalLoaded.value,
    ] as const,
  async ([live, synced, editor, , localLoaded]) => {
    if (!live || !synced || !editor || !localLoaded) return;
    await scanCopies().catch((error: unknown) =>
      console.warn('Failed to look at the copies of this page:', error)
    );
  }
);

/** Each scan of the copies in turn, until the member leaves or loads the page again. */
async function scanCopies() {
  const pageId = props.pageId;
  const load = loadCount.value;
  const stillHere = () => load === loadCount.value && pageId === props.pageId;
  await heldCopies.scan();
  if (!stillHere()) return;
  await offlineMerge.scan();
  if (!stillHere()) return;
  if (canEdit.value) await incomingCopies.scan();
}

// A check that waited for the schema of the editor runs when the editor is there
watch(
  () => editorRef.value?.editor,
  (editor) => {
    if (editor) offlineMerge.editorReady();
  }
);

/** Whether this open may compare the copies and make the page live. */
async function mayAdopt(editor: unknown): Promise<boolean> {
  const pageId = htmlLoadedForPageId.value;
  if (!pageId || pageId !== props.pageId || !editor) return false;
  if (bodyMode.value !== 'edit' || !canEdit.value || collaborative.value || adopting.value) {
    return false;
  }
  if (adoptionAttemptedFor === pageId || isAdoptionOff() || !navigator.onLine) return false;
  if (loadedSyncState === 'SYNCED' || loadedPageType !== 'document') return false;
  if (heldSettledLoad.value !== loadCount.value || bodyBase.stale) return false;
  // A save that waits, or an edit that was never sent: the saved-text path goes first
  if (pending || contentSaveTimeout || held.value.some((entry) => entry.draftId)) return false;
  if (isEncrypted.value && (await currentWorkspaceKey()).kind === 'locked') return false;
  return true;
}

watch(
  () =>
    [
      bodyMode.value,
      canEdit.value,
      editorRef.value?.editor,
      collaborative.value,
      heldSettledLoad.value,
    ] as const,
  async ([, , editor]) => {
    if (!(await mayAdopt(editor))) return;
    const pageId = props.pageId;
    const orgId = authStore.currentOrganizationId;
    const schema = editorRef.value?.editor?.schema;
    if (!orgId || !schema) return;
    const load = loadCount.value;
    adoptionAttemptedFor = pageId;
    adopting.value = true;
    try {
      await bodySavesSettled(pageId);
      if (load !== loadCount.value || pending) return;
      const result = await adoptOnOpen({
        orgId,
        pageId,
        schema,
        html: originalHtmlContent,
        revision: bodyBase.revision,
        syncState: loadedSyncState === 'NEEDS_CHOICE' ? 'NEEDS_CHOICE' : 'LEGACY',
        deviceDoc: ydoc.value,
      });
      if (load !== loadCount.value) return;
      if (result.kind === 'needs-choice') {
        loadedSyncState = 'NEEDS_CHOICE';
        choiceState.value = 'NEEDS_CHOICE';
      }
      if (result.kind === 'adopted') useToast().info(t('pageBody.nowLive'));
      if (result.kind === 'adopted' || result.kind === 'conflict') {
        adopting.value = false;
        await loadPage();
      }
    } catch (error) {
      // Nothing changed that the saved-text path cannot carry on from
      console.warn('Failed to make the page live:', error);
    } finally {
      adopting.value = false;
    }
  }
);

/**
 * A save was refused: the right to edit was removed while the page was open.
 * Stop saving. The unsent edit stays a draft on this device and is offered for
 * copying.
 */
function markReadOnly(pageId: string) {
  if (pageId !== htmlLoadedForPageId.value) return;
  pageCanEdit.value = false;
  if (contentSaveTimeout) clearTimeout(contentSaveTimeout);
  contentSaveTimeout = null;
  pending = null;
  void showHeld(pageId, deviceDoc(), originalHtmlContent);
}

/**
 * The stored body is not the one this text was made from. Stop saving. The text
 * stays a draft on this device and is offered for copying.
 */
function markChangedElsewhere(edit: PendingBody) {
  if (left || edit.base !== bodyBase || edit.pageId !== htmlLoadedForPageId.value) {
    useToast().error(t('pageBody.changedElsewhereToast'));
    return;
  }
  if (contentSaveTimeout) clearTimeout(contentSaveTimeout);
  contentSaveTimeout = null;
  pending = null;
  bodyMode.value = 'changed';
}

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
  if (!canEdit.value) return;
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
    adoptionAttemptedFor = null;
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
  convertedPageId = null;
  hasBeenModified.value = false;
  pageTitle.value = '';
  pageContent.value = '';
  originalHtmlContent = '';
  choiceState.value = 'LEGACY';
  choiceHtml.value = '';
  htmlLoadedForPageId.value = null;
  bodyMode.value = null;
  pageCanEdit.value = true;
  pageSync.clear();
  pageSync.forgetRefusal();
  bodySynced.value = false;
  clearHeld();
  heldCopies.reset();
  incomingCopies.reset();
  offlineMerge.reset();
  offlineEdit.value = false;
}

/**
 * Send the pending edit now, to the page it was made on. A failure keeps it
 * pending (and its draft on the device), so that leaving tries again.
 */
async function savePending() {
  // Started at once, so that a caller waits for it with bodySavesSettled
  void derivedSave.flush();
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
      saveFromBase(edit.base, (expectedRevision) =>
        pagesStore.updatePageData(edit.pageId, { htmlContent: edit.html, expectedRevision })
      )
    );
    edit.saved();
    useUploadsStore()
      .savedInPage(edit.html)
      .catch((error: unknown) => console.error('Failed to clear the uploaded images:', error));
    syncStore.markSaved(opId);
  } catch (e) {
    console.error('Failed to save content:', e);
    syncStore.markError(opId, 'Failed to save content');
    if (isReadOnlyRefusal(e)) return markReadOnly(edit.pageId);
    // The page is open for live editing: the server kept the text for a member and did not
    // apply it. Not retried, and the draft stays on this device
    if (isIncomingCopyStored(e)) return useToast().info(t('pageBody.storedForReview'));
    // Never retried: a retry would need the new revision, over the other text
    if (isStaleBodyRefusal(e)) return markChangedElsewhere(edit);
    keepPending(edit, e);
  }
}

/**
 * Keep an edit that was not saved, unless there is a newer one. When the rate limit refused
 * it, send it once the server allows it. A newer edit replaces both the text and this timer.
 * The save still names the revision its text was made from.
 */
function keepPending(edit: PendingBody, error: unknown) {
  if (pending || edit.pageId !== htmlLoadedForPageId.value) return;
  pending = edit;
  if (unmounted || contentSaveTimeout || !isRateLimited(error)) return;
  contentSaveTimeout = setTimeout(() => void savePending(), retryDelayMs(error));
}

// A page whose text exists only as state is converted by the first member who
// can edit it. Once per visit: a second refusal must not make a loop
const { converting, convert } = useStateConversion();
let convertedPageId: string | null = null;
watch(
  () => [bodyMode.value, canEdit.value, editorRef.value?.editor] as const,
  async ([mode, editable, editor]) => {
    const pageId = htmlLoadedForPageId.value;
    if (mode !== 'unconverted' || !editable || !editor || !pageId) return;
    if (convertedPageId === pageId) return;
    convertedPageId = pageId;
    const load = loadCount.value;
    const result = await convert(pageId, editor.schema);
    if (result !== 'reload' || left || loadCount.value !== load) return;
    await loadPage();
  }
);
/** Whether a version can be restored over the page as it is shown now. */
const restoreAccess = computed(() => {
  if (!canEdit.value) return 'read-only';
  // A SYNCED page restores in the browser, into the live document, once its body has synced
  if (collaborative.value) return liveForRestore() ? 'ready' : 'unavailable';
  const loaded = ['edit', 'unsupported', 'unconverted'].includes(bodyMode.value ?? '');
  return loaded ? 'ready' : 'unavailable';
});

/**
 * Before a restore: the server must have the pending title and text, so that it
 * can keep them in a version. Null: it does not, and nothing may be restored.
 */
async function revisionForRestore(): Promise<number | null> {
  const pageId = props.pageId;
  blurIfFocused(titleHeading.value);
  await flushTitle();
  await savePending();
  await bodySavesSettled(pageId);
  if (props.pageId !== pageId || pending || bodyBase.stale) return null;
  return bodyBase.revision;
}

async function showRestored() {
  await loadPage();
  // A restored empty page is still not one to clean up
  hasBeenModified.value = true;
}

// No notice while the text is on its way
const noticeMode = computed(() => {
  if (converting.value) return null;
  // Only the live body is missing: the saved copy of the page may have no text yet
  return sealed.locked.value && bodyMode.value === 'edit' ? 'locked' : bodyMode.value;
});

const mountedEpoch = viewEpoch.value;

onBeforeUnmount(() => blurIfFocused(titleHeading.value));

onUnmounted(async () => {
  // A remount (after an unlock) shows the same page again: the user did not leave it
  const remounting = viewEpoch.value !== mountedEpoch;
  window.removeEventListener('online', reloadWhenOnline);
  unmounted = true;
  left = !remounting;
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
  pageCanEdit.value = true;
  pageSync.clear();
  bodySynced.value = false;
  offlineEdit.value = false;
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
    const mode = loadedMode(page, pageId);
    applyLoadedPage(page, pageId, mode);
    if (mode === 'edit') pageSync.apply(page, pageId);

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
  // A SYNCED page is never converted: that would write the saved text
  if (page.syncState === 'SYNCED') return 'edit';
  return isOnlyInYjsState(page) ? 'unconverted' : 'edit';
}

function applyLoadedPage(
  page: Pick<
    Page,
    'title' | 'htmlContent' | 'canEdit' | 'contentRevision' | 'htmlFromYjs' | 'syncState' | 'type'
  >,
  pageId: string,
  mode: BodyMode
) {
  // A locked workspace returns ciphertext: never show it, never save over it
  const html = mode === 'locked' ? '' : (page.htmlContent ?? '');
  pageTitle.value = page.title;
  pageContent.value = html;
  originalHtmlContent = html;
  bodyBase = { revision: page.contentRevision, stale: false };
  bodyMode.value = mode;
  pageCanEdit.value = page.canEdit !== false;
  htmlLoadedForPageId.value = pageId;
  loadedSyncState = page.syncState ?? 'LEGACY';
  choiceState.value = loadedSyncState ?? 'LEGACY';
  choiceHtml.value = html;
  choiceRevision.value = page.contentRevision;
  loadedPageType = page.type ?? 'document';

  // Mark as modified if it already has content or a title (existing page)
  const hasTitle = !!page.title && page.title !== 'Untitled';
  if (holdsContent(page, mode, html) || hasTitle) hasBeenModified.value = true;
}

/** An existing page must never be binned as an empty one on leave. */
function holdsContent(
  page: Pick<Page, 'htmlFromYjs' | 'syncState'>,
  mode: BodyMode,
  html: string
): boolean {
  // The text is not shown, or the converted page can still hold annotations.
  // The saved text of a SYNCED page does not tell what its body holds
  if (mode === 'locked' || mode === 'unconverted' || page.htmlFromYjs) return true;
  if (page.syncState === 'SYNCED') return true;
  return !!html.trim() && html !== '<p></p>';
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
  const cached = pagesStore.pages.get(pageId);
  // A page that is not live is read-only offline, as it always was
  if (cached?.syncState !== 'SYNCED' || !cached.yjsLineage) return showOfflineCopy(pageId);
  const load = loadCount.value;
  // A live page that this device kept in sync once can be edited offline, from its own copy
  openOfflineLive(pageId, load)
    .catch((error: unknown) => {
      console.warn('Failed to open the page for offline editing:', error);
      return false;
    })
    .then((opened) => {
      if (!opened && load === loadCount.value && props.pageId === pageId) showOfflineCopy(pageId);
    });
}

/**
 * Offline, a live page opens for editing only when this device has the copy of its history,
 * a base from a sync, and the member could edit it then. Any other page is read-only.
 */
async function openOfflineLive(pageId: string, load: number): Promise<boolean> {
  const copy = await editableOfflineCopy(pageId);
  // The member may have moved to another page, or loaded this one again, during the waits
  if (!copy || load !== loadCount.value || props.pageId !== pageId) return false;
  const { cached, lineage } = copy;
  htmlLoadedForPageId.value = pageId;
  bodyMode.value = 'edit';
  pageCanEdit.value = true;
  loadedSyncState = 'SYNCED';
  choiceState.value = 'SYNCED';
  bodyBase = { revision: cached.contentRevision ?? 0, stale: false };
  offlineEdit.value = true;
  pageSync.apply({ syncState: 'SYNCED', yjsLineage: lineage }, pageId);
  return true;
}

/** The copy of a live page on this device, or null while there is no key for it. */
async function liveCopyOf(pageId: string, history: string) {
  const owner = await localCopyOwner();
  if (!owner) return null;
  const { userId, orgId, cipher } = owner;
  const target = { userId, orgId, pageId, encrypted: !!cipher };
  const org = authStore.currentOrganization;
  if (!org || syncFormatOf(org) !== 'envelope') return { ...target, lineage: history };
  const key = await workspaceKey(org.id);
  return key && { ...target, lineage: copyLineage(history, key.keyEpoch) };
}

/** The cached live page and its history, when this device may edit its copy offline. */
async function editableOfflineCopy(pageId: string) {
  const cached = pagesStore.pages.get(pageId);
  const lineage = cached?.syncState === 'SYNCED' ? cached.yjsLineage : null;
  if (!cached || !lineage || pagesStore.isCiphertext(pageId)) return null;
  const target = await liveCopyOf(pageId, lineage);
  if (!target) return null;
  const editable = (await baseAllowsEditing(target)) && (await hasLocalCopy(target));
  return editable ? { cached, lineage } : null;
}

function showOfflineCopy(pageId: string) {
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
  if (offline || offlineEdit.value || error.value) void loadPage();
}

function onUnsupportedContent() {
  bodyMode.value = 'unsupported';
}

function updateTitle(event: Event) {
  const target = event.target as HTMLHeadingElement;
  const text = target.textContent?.trim() ?? '';
  const newTitle = text || 'Untitled';
  const pageId = titlePageId(target);
  // Only a real edit saves: not a blur of an unchanged or still empty heading
  if (!canEdit.value || text === pageTitle.value.trim() || newTitle === pageTitle.value) return;
  pageTitle.value = newTitle;

  // Mark as modified if title changed to something meaningful
  if (newTitle && newTitle !== 'Untitled') {
    hasBeenModified.value = true;
  }

  saveTitleLater(pageId, newTitle);
}

/**
 * A change of the shared document: derive the saved copy. Only a member who can edit,
 * and only after the first full sync: before it the document may be incomplete, and an
 * empty one would replace the copy.
 */
function queueDerivedCopy(pageId: string, html: string) {
  const lineage = pageSync.lineage.value;
  if (!lineage || !bodyEditable.value) return;
  derivedSave.queue(pageId, lineage, html, isSynced.value);
}

function onContentUpdate(content: string) {
  // Only an editor loaded from the stored content of this page may save
  const pageId = htmlLoadedForPageId.value;
  if (pageId !== props.pageId) return;
  if (collaborative.value) return queueDerivedCopy(pageId, content);
  if (!bodyEditable.value) return;
  pageContent.value = content;

  // Mark as modified if content is meaningful
  const hasContent =
    content && content.trim() && content !== '<p></p>' && content !== '<p><br></p>';
  if (!hasContent) return;
  hasBeenModified.value = true;

  // Save htmlContent via REST API (debounced)
  const base = bodyBase;
  pending = {
    pageId,
    html: content,
    base,
    saved: keepDraft(pageId, draftId, content, base.revision),
  };
  syncStore.startOperation(`content-${pageId}`, 'content');
  if (contentSaveTimeout) {
    clearTimeout(contentSaveTimeout);
  }
  contentSaveTimeout = setTimeout(() => void savePending(), 2000);
}

async function selectIcon(icon: string | null) {
  try {
    await pagesStore.updatePageData(props.pageId, { icon });
  } catch (e) {
    console.error('Failed to save icon:', e);
    if (isReadOnlyRefusal(e)) markReadOnly(props.pageId);
  }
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

      <SealedSyncNotices v-bind="sealed.notices.value" />

      <!-- Cover Image -->
      <PageCoverImage
        :cover-url="coverUrl"
        :page-id="props.pageId"
        :org-id="coverOrgId"
        :read-only="!canEdit"
        @update="loadPage"
      />

      <!-- Page Header -->
      <header class="page-header">
        <PageIconButton
          :icon="pagesStore.currentPage?.icon"
          :read-only="!canEdit"
          @select="selectIcon"
        />
        <div class="page-meta">
          <h1
            ref="titleHeading"
            class="page-title"
            :contenteditable="canEdit"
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
          <button v-if="canEdit" class="action-btn" title="Import Markdown" @click="importFromFile">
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

      <PageBodyNotices
        :mode="noticeMode"
        :held="held"
        :read-only="!canEdit"
        @dismiss="dismissHeld"
        @show-current="loadPage"
      />

      <HeldCopyPrompts
        :page-id="props.pageId"
        :prompts="allPrompts"
        :view-only="allViewOnly"
        :page-now="blockEntriesOfEditor"
      />

      <PageChoice
        :org-id="coverOrgId"
        :page-id="props.pageId"
        :html="choiceHtml"
        :revision="choiceRevision"
        :schema="choiceSchema"
        :sync-state="choiceState"
        :can-choose="canChoose"
        :read-only="!pageCanEdit"
        :saved-at="pagesStore.currentPage?.updatedAt ?? null"
        :prepare="settleBodySaves"
        @reload="loadPage"
        @applied="afterChoice"
      />

      <!-- Page Body -->
      <div class="page-body">
        <template v-if="showEditor">
          <TiptapEditor
            :key="editorKey"
            ref="editorRef"
            v-bind="bodySource"
            placeholder="Start writing, or press '/' for commands..."
            :editable="bodyEditable"
            :org-id="editorOrgId"
            :page-id="props.pageId"
            @update:model-value="onContentUpdate"
            @unsupported-content="onUnsupportedContent"
          />
          <!-- The menu takes its element out of the page, so Vue cannot swap it
               in place: the wrapper is what comes and goes -->
          <div v-if="canUseAi">
            <AiBubbleMenu :editor="editorRef!.editor!" />
          </div>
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
      :access="restoreAccess"
      :schema="choiceSchema"
      :prepare="revisionForRestore"
      :live="liveForRestore"
      @close="closeVersionHistory"
      @restored="showRestored"
      @changed="loadPage"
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

  .header-actions {
    flex-basis: 100%;
    flex-wrap: wrap;
    padding-top: var(--space-2);
  }
}
</style>
