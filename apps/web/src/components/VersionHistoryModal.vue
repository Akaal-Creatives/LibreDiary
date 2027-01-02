<script setup lang="ts">
import { ref, watch, computed, nextTick } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Schema } from '@tiptap/pm/model';
import VersionList from '@/components/VersionList.vue';
import VersionHistoryState from '@/components/VersionHistoryState.vue';
import VersionPreview from '@/components/VersionPreview.vue';
import SavedCopyPreview from '@/components/SavedCopyPreview.vue';
import ComparePages from '@/components/ComparePages.vue';
import { versionsService, type PageVersion } from '@/services';
import { pagesService, type SavedCopySummary } from '@/services/pages.service';
import {
  readSavedCopy,
  restoreIntoLivePage,
  restoreVersionIntoLivePage,
  type LivePage,
  type SavedCopyContent,
} from '@/services/saved-copy';
import { blockEntriesOfDocument, type BlockEntry } from '@/services/content-merge';
import type { Choice } from '@/services/compare-blocks';
import { ApiError } from '@/services/api';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { useEncryption } from '@/composables/useEncryption';
import { savedCopyName } from '@/utils/savedCopyName';
import { useOrganizationsStore } from '@/stores';
import {
  readVersionContent,
  restoreVersion as restoreVersionText,
  type VersionContent,
} from '@/services/version-content';
import { isLiveRestoreRefusal, isReadOnlyRefusal, isStaleBodyRefusal } from '@/utils/readOnly';
import { formatRefusal } from '@/services/format-refusal';
import { useToast } from '@/composables/useToast';
import { trapFocus } from '@/utils/trapFocus';

const { t } = useI18n();

const props = defineProps<{
  pageId: string;
  pageTitle: string;
  isOpen: boolean;
  /** `unavailable`: the page must be loaded again before a restore. */
  access: 'ready' | 'read-only' | 'unavailable';
  /** The editor's schema, to read versions that have no saved text. */
  schema: Schema | null;
  /** Save what is pending; the revision of the page, or null when that failed. */
  prepare: () => Promise<number | null>;
  /** The live page that can take a saved copy back, or null (not live, or not editable). */
  live: () => LivePage | null;
  /** A canvas: it has no versions, and a saved copy adds its elements back. */
  canvas?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'restored'): void;
  /** The page is not the one that was loaded. */
  (e: 'changed'): void;
}>();

const orgStore = useOrganizationsStore();

// State
const loading = ref(true);
const versions = ref<PageVersion[]>([]);
// Null: the saved copies could not be loaded
const copies = ref<SavedCopySummary[] | null>([]);
const selectedCopy = ref<SavedCopySummary | null>(null);
const copyContent = ref<SavedCopyContent | null>(null);
const copyFailed = ref(false);
// The compare screen of the selected copy: the page as it was when the screen opened
const comparing = ref(false);
const compareSnapshot = ref<BlockEntry[]>([]);
const remembered = ref<ReadonlyMap<string, Choice>>(new Map());
const restoring = ref(false);
const selectedVersion = ref<PageVersion | null>(null);
const content = ref<VersionContent | null>(null);
const previewFailed = ref(false);
// Read out by screen readers: why a restore did not happen
const status = ref('');
const error = ref<string | null>(null);
const dialog = ref<HTMLElement | null>(null);
const closeButton = ref<HTMLButtonElement | null>(null);
// The list entry the preview was opened from
const returnTo = ref<string | null>(null);
let opener: HTMLElement | null = null;

const orgId = computed(() => orgStore.currentOrganization?.id);

/** What the list area shows instead of the list, or null for the list. */
const listState = computed<'loading' | 'error' | 'empty' | null>(() => {
  if (loading.value) return 'loading';
  if (error.value) return 'error';
  // Copies that failed to load still get the list, with its note
  return versions.value.length === 0 && copies.value?.length === 0 ? 'empty' : null;
});

watch(
  () => [props.isOpen, props.pageId] as const,
  ([open]) => {
    showList();
    returnTo.value = null;
    status.value = '';
    if (open) {
      loadVersions();
    }
  }
);

watch(
  () => props.isOpen,
  async (open) => {
    if (!open) return opener?.focus();
    opener = document.activeElement as HTMLElement | null;
    await nextTick();
    closeButton.value?.focus();
  }
);

// A lock takes the keys away: no text that was opened with them stays on the screen
watch(useEncryption().isUnlocked, (unlocked) => {
  if (!unlocked && orgStore.currentOrganization?.isEncrypted !== false) showList();
});

async function loadVersions() {
  if (!orgId.value) return;

  loading.value = true;
  error.value = null;

  const org = orgId.value;
  const pageId = props.pageId;
  // A failure of the saved copies leaves the versions usable
  const loadingCopies = pagesService.listSavedCopies(org, pageId).then(
    (answer) => answer.copies,
    (e: unknown) => {
      console.error('Failed to load saved copies:', e);
      return null;
    }
  );
  try {
    // A canvas has no text, so it has no versions to restore
    versions.value = props.canvas ? [] : await versionsService.getVersions(org, pageId);
    copies.value = await loadingCopies;
  } catch (e) {
    console.error('Failed to load versions:', e);
    error.value = t('versionHistory.failedToLoad');
  } finally {
    loading.value = false;
  }
}

function showList() {
  returnTo.value = selectedVersion.value?.id ?? selectedCopy.value?.id ?? null;
  selectedVersion.value = null;
  content.value = null;
  previewFailed.value = false;
  selectedCopy.value = null;
  copyContent.value = null;
  copyFailed.value = false;
  comparing.value = false;
  remembered.value = new Map();
}

async function selectCopy(copy: SavedCopySummary) {
  if (!orgId.value) return;
  showList();
  status.value = '';
  selectedCopy.value = copy;
  const shown = () => selectedCopy.value?.id === copy.id;
  try {
    const read = await readSavedCopy(orgId.value, props.pageId, copy, props.schema);
    if (shown()) copyContent.value = read;
  } catch (e) {
    console.error('Failed to read the saved copy:', e);
    if (!shown()) return;
    copyFailed.value = true;
    status.value = formatRefusal(e) ?? '';
  }
}

/** Whether the live page can take the selected copy back. */
const copyAccess = computed<'ready' | 'read-only' | 'not-live'>(() => {
  if (props.access === 'read-only') return 'read-only';
  return props.live() ? 'ready' : 'not-live';
});

const pageNow = (page: LivePage) =>
  page.editor ? blockEntriesOfDocument(page.editor.state.doc) : [];
const keysOf = (entries: BlockEntry[]) => entries.map((entry) => entry.key);

const compareFirst = computed(() => ({
  label: t('heldCopy.pageNow'),
  blocks: keysOf(compareSnapshot.value),
}));
const compareSecond = computed(() => ({
  label: selectedCopy.value ? savedCopyName(selectedCopy.value, t) : '',
  blocks: keysOf(copyBlocks() ?? []),
}));

function copyBlocks(): BlockEntry[] | null {
  const read = copyContent.value;
  return read?.kind === 'text' ? read.blocks : null;
}

function openCompare() {
  const page = props.live();
  if (!page || !copyBlocks()) return;
  compareSnapshot.value = pageNow(page);
  status.value = '';
  comparing.value = true;
}

async function closeCompare() {
  comparing.value = false;
  // Back to the button that opened the screen, inside this dialog
  await nextTick();
  dialog.value?.querySelector<HTMLElement>('[data-test="compare"]')?.focus();
}

function restoreRefusal(e: unknown): string {
  if (e instanceof WorkspaceLockedError) return t('savedCopies.locked');
  if (
    e instanceof ApiError &&
    ['TOO_MANY_DEVICE_COPIES', 'DEVICE_COPY_STORAGE_FULL'].includes(e.code)
  ) {
    return t('savedCopies.storageFull');
  }
  return t('savedCopies.failedToRestore');
}

/** What a restore of the selected copy needs, or null when none may start now. */
function copyRestoreTarget() {
  const page = props.live();
  const read = copyContent.value;
  if (!page || read?.kind !== 'text' || restoring.value) return null;
  // A canvas takes the elements of the copy; a page takes its blocks
  if (props.canvas) return read.doc ? { page, blocks: [], copyDoc: read.doc } : null;
  if (!read.blocks) return null;
  return { page, blocks: read.blocks, copyDoc: read.doc };
}

/** The compare screen closes: the status says why the copy is not (all) in the page. */
function refuseCopy(message: string) {
  comparing.value = false;
  refuse(message);
}

/**
 * Bring the selected copy back. `chosen` absent: replace the page with the whole copy.
 * The page as it is now is kept as a saved copy first; if that fails, nothing changes.
 */
async function restoreCopy(chosen?: string[]) {
  const target = copyRestoreTarget();
  if (!target) return;
  const { page, blocks, copyDoc } = target;
  const snapshot = chosen ? compareSnapshot.value : pageNow(page);
  const originals = new Map([...blocks, ...snapshot].map((entry) => [entry.key, entry.json]));

  restoring.value = true;
  status.value = '';
  try {
    const skipped = await restoreIntoLivePage(page, {
      compared: keysOf(snapshot),
      chosen: chosen ?? keysOf(blocks),
      originals,
      copyDoc,
    });
    if (skipped > 0) return refuseCopy(t('savedCopies.partly'));
    useToast().success(
      t(props.canvas ? 'savedCopies.canvasRestored' : 'savedCopies.restored'),
      8000
    );
    close();
  } catch (e) {
    console.error('Failed to bring the saved copy back:', e);
    refuseCopy(restoreRefusal(e));
  } finally {
    restoring.value = false;
  }
}

async function selectVersion(version: PageVersion) {
  if (!orgId.value) return;
  showList();
  status.value = '';
  selectedVersion.value = version;
  const shown = () => selectedVersion.value?.id === version.id;
  try {
    const read = await readVersionContent(orgId.value, props.pageId, version, props.schema);
    if (shown()) content.value = read;
  } catch (e) {
    console.error('Failed to read the version:', e);
    if (!shown()) return;
    previewFailed.value = true;
    status.value = formatRefusal(e) ?? '';
  }
}

const refusalMessage = (e: unknown) => {
  if (e instanceof WorkspaceLockedError) return t('savedCopies.locked');
  if (isStaleBodyRefusal(e)) return t('versionHistory.changedElsewhere');
  if (isReadOnlyRefusal(e)) return t('pageBody.readOnly');
  if (isLiveRestoreRefusal(e)) return t('versionHistory.liveRestore');
  return t('versionHistory.failedToRestore');
};

/**
 * The version as the preview shows it. On a live page the browser restores, so a version whose
 * blocks this editor cannot place is for reading only.
 */
const shownContent = computed<VersionContent | null>(() => {
  const read = content.value;
  if (read?.kind !== 'text' || read.blocks || !props.live()) return read;
  return { ...read, restorable: false };
});

/** What a restore needs, or null when none may start now. */
function restoreTarget() {
  const version = selectedVersion.value;
  const read = shownContent.value;
  const org = orgId.value;
  if (!org || !version || read?.kind !== 'text' || !read.restorable) return null;
  if (props.access !== 'ready' || restoring.value) return null;
  return { org, version, restoreHtml: read.restoreHtml, blocks: read.blocks, doc: read.doc };
}

/**
 * Restore into a live page, in the browser: the server keeps the body of a SYNCED page in its
 * live document only. The page is not loaded again: every member gets the restore as an edit.
 */
async function restoreVersionLive(page: LivePage) {
  const target = restoreTarget();
  // Never the server path for a live page: it refuses, and the text would be lost meanwhile
  if (!target?.blocks) return;
  const version = { blocks: target.blocks, doc: target.doc };
  restoring.value = true;
  status.value = '';
  try {
    const skipped = await restoreVersionIntoLivePage(page, version);
    if (skipped > 0) return refuse(t('versionHistory.livePartly'));
    useToast().success(t('versionHistory.liveRestored'), 8000);
    close();
  } catch (e) {
    console.error('Failed to restore the version into the live page:', e);
    refuse(restoreRefusal(e));
  } finally {
    restoring.value = false;
  }
}

/**
 * Say why nothing was restored. The page is then often read again, which takes
 * the restore button away: the focus must not be on it, or it leaves the dialog.
 */
function refuse(message: string) {
  status.value = message;
  closeButton.value?.focus();
}

/** A live page restores in the browser; any other page asks the server. */
function startRestore() {
  const page = props.live();
  return page ? restoreVersionLive(page) : restoreVersion();
}

async function restoreVersion() {
  const target = restoreTarget();
  if (!target) return;
  const { org, version, restoreHtml } = target;

  restoring.value = true;
  status.value = '';
  const pageId = props.pageId;

  try {
    const expectedRevision = await props.prepare();
    if (expectedRevision === null) {
      refuse(t('versionHistory.unsaved'));
      return;
    }
    await restoreVersionText(org, pageId, version.id, {
      expectedRevision,
      ...(restoreHtml !== undefined && { restoreHtml }),
    });
    if (props.pageId !== pageId) return;
    emit('restored');
    // Out of the way of the restored text; the toast is read out politely
    useToast().success(t('versionHistory.restored'), 8000);
    close();
  } catch (e) {
    console.error('Failed to restore version:', e);
    refuse(refusalMessage(e));
    if (isStaleBodyRefusal(e) || isReadOnlyRefusal(e) || isLiveRestoreRefusal(e)) emit('changed');
  } finally {
    restoring.value = false;
  }
}

/** Escape closes; Tab stays inside the dialog. */
function onKeydown(event: KeyboardEvent) {
  // The compare screen handles its own keys
  if (comparing.value) return;
  if (event.key === 'Escape') close();
  trapFocus(event, dialog.value ?? undefined);
}

function close() {
  emit('close');
}
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="isOpen" class="modal-overlay" @click.self="close">
        <div
          ref="dialog"
          class="modal-container"
          role="dialog"
          aria-modal="true"
          aria-labelledby="version-history-title"
          @keydown="onKeydown"
        >
          <!-- Header -->
          <header class="modal-header">
            <div class="header-content">
              <div class="header-icon">
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                  <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.5" />
                  <path
                    d="M10 5.5V10L13 12"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </div>
              <div>
                <h2 id="version-history-title" class="modal-title">
                  {{ canvas ? $t('savedCopies.title') : $t('versionHistory.title') }}
                </h2>
                <p class="modal-subtitle">{{ pageTitle }}</p>
              </div>
            </div>
            <button
              ref="closeButton"
              class="close-btn"
              :aria-label="$t('common.close')"
              @click="close"
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path
                  d="M15 5L5 15M5 5L15 15"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </header>

          <p class="restore-status" role="status" aria-live="polite">{{ status }}</p>

          <!-- Preview of one version -->
          <VersionPreview
            v-if="selectedVersion"
            :key="selectedVersion.id"
            :version="selectedVersion"
            :content="shownContent"
            :failed="previewFailed"
            :access="access"
            :live="live() !== null"
            :restoring="restoring"
            @back="showList"
            @restore="startRestore"
          />

          <!-- Preview of one saved copy -->
          <SavedCopyPreview
            v-else-if="selectedCopy"
            :key="selectedCopy.id"
            :copy="selectedCopy"
            :content="copyContent"
            :failed="copyFailed"
            :access="copyAccess"
            :canvas="canvas"
            :restoring="restoring"
            @back="showList"
            @compare="openCompare"
            @replace="restoreCopy()"
          />

          <VersionHistoryState
            v-else-if="listState"
            :state="listState"
            :error="error"
            @retry="loadVersions"
          />

          <!-- Version List -->
          <VersionList
            v-else
            :versions="versions"
            :copies="copies"
            :focus-id="returnTo"
            @select="selectVersion"
            @select-copy="selectCopy"
          />

          <Teleport v-if="comparing" to="body">
            <ComparePages
              :first="compareFirst"
              :second="compareSecond"
              :remembered="remembered"
              :busy="restoring"
              :intro="t('savedCopies.compareIntro')"
              @choices-change="remembered = $event"
              @apply="restoreCopy"
              @cancel="closeCompare"
            />
          </Teleport>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* Modal Overlay — warm-tinted scrim with stronger presence */
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-6);
  background: rgba(44, 47, 44, 0.52);
  backdrop-filter: blur(8px);
}

/* Container — layered shadow for tactile depth */
.modal-container {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 460px;
  max-height: calc(100vh - var(--space-16));
  overflow: hidden;
  background: var(--color-surface);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-2xl);
  box-shadow:
    var(--shadow-xl),
    0 0 0 1px rgba(44, 47, 44, 0.04);
}

/* Header */
.modal-header {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  justify-content: space-between;
  padding: var(--space-5) var(--space-6);
  border-bottom: 1px solid var(--color-border);
}

.header-content {
  display: flex;
  gap: var(--space-3);
  align-items: center;
}

.header-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  color: var(--color-accent);
  background: var(--color-accent-subtle);
  border-radius: var(--radius-lg);
}

.modal-title {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 600;
  line-height: var(--leading-tight);
  color: var(--color-text-primary);
}

.modal-subtitle {
  margin: 2px 0 0;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

/* Close button — visible, accessible 44px touch target */
.close-btn {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  color: var(--color-text-secondary);
  cursor: pointer;
  background: var(--color-hover);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-md);
  transition:
    color var(--transition-fast),
    background var(--transition-fast),
    border-color var(--transition-fast);
}

.close-btn:hover {
  color: var(--color-text-primary);
  background: var(--color-active);
  border-color: var(--color-border);
}

.close-btn:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

.restore-status {
  padding: var(--space-3) var(--space-6) 0;
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
}

.restore-status:empty {
  padding: 0;
}

/* Transitions — organic cubic-bezier for natural feel */
.modal-enter-active {
  transition: opacity 0.25s cubic-bezier(0.4, 0, 0.2, 1);
}

.modal-leave-active {
  transition: opacity 0.15s cubic-bezier(0.4, 0, 0.2, 1);
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}

.modal-enter-active .modal-container {
  transition:
    transform 0.3s cubic-bezier(0.34, 1.56, 0.64, 1),
    opacity 0.25s cubic-bezier(0.4, 0, 0.2, 1);
}

.modal-leave-active .modal-container {
  transition:
    transform 0.15s cubic-bezier(0.4, 0, 0.2, 1),
    opacity 0.15s cubic-bezier(0.4, 0, 0.2, 1);
}

.modal-enter-from .modal-container {
  opacity: 0;
  transform: scale(0.96) translateY(8px);
}

.modal-leave-to .modal-container {
  opacity: 0;
  transform: scale(0.98) translateY(4px);
}
</style>
