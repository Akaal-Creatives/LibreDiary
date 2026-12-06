<script setup lang="ts">
import { ref, watch, computed, nextTick } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Schema } from '@tiptap/pm/model';
import VersionList from '@/components/VersionList.vue';
import VersionPreview from '@/components/VersionPreview.vue';
import { versionsService, type PageVersion } from '@/services';
import { useOrganizationsStore } from '@/stores';
import { readVersionContent, type VersionContent } from '@/services/version-content';
import { isLiveRestoreRefusal, isReadOnlyRefusal, isStaleBodyRefusal } from '@/utils/readOnly';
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

async function loadVersions() {
  if (!orgId.value) return;

  loading.value = true;
  error.value = null;

  try {
    versions.value = await versionsService.getVersions(orgId.value, props.pageId);
  } catch (e) {
    console.error('Failed to load versions:', e);
    error.value = t('versionHistory.failedToLoad');
  } finally {
    loading.value = false;
  }
}

function showList() {
  returnTo.value = selectedVersion.value?.id ?? null;
  selectedVersion.value = null;
  content.value = null;
  previewFailed.value = false;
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
    if (shown()) previewFailed.value = true;
  }
}

const refusalMessage = (e: unknown) => {
  if (isStaleBodyRefusal(e)) return t('versionHistory.changedElsewhere');
  if (isReadOnlyRefusal(e)) return t('pageBody.readOnly');
  if (isLiveRestoreRefusal(e)) return t('versionHistory.liveRestore');
  return t('versionHistory.failedToRestore');
};

/** What a restore needs, or null when none may start now. */
function restoreTarget() {
  const version = selectedVersion.value;
  const read = content.value;
  const org = orgId.value;
  if (!org || !version || read?.kind !== 'text' || !read.restorable) return null;
  if (props.access !== 'ready' || restoring.value) return null;
  return { org, version, htmlContent: read.htmlContent };
}

/**
 * Say why nothing was restored. The page is then often read again, which takes
 * the restore button away: the focus must not be on it, or it leaves the dialog.
 */
function refuse(message: string) {
  status.value = message;
  closeButton.value?.focus();
}

async function restoreVersion() {
  const target = restoreTarget();
  if (!target) return;
  const { org, version, htmlContent } = target;

  restoring.value = true;
  status.value = '';
  const pageId = props.pageId;

  try {
    const expectedRevision = await props.prepare();
    if (expectedRevision === null) {
      refuse(t('versionHistory.unsaved'));
      return;
    }
    await versionsService.restoreVersion(org, pageId, version.id, {
      expectedRevision,
      ...(htmlContent !== undefined && { htmlContent }),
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
                  {{ $t('versionHistory.title') }}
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
            :content="content"
            :failed="previewFailed"
            :access="access"
            :restoring="restoring"
            @back="showList"
            @restore="restoreVersion"
          />

          <!-- Loading Skeleton -->
          <div v-else-if="loading" class="modal-loading">
            <div class="skeleton-list">
              <div v-for="i in 4" :key="i" class="skeleton-item">
                <div class="skeleton-badge"></div>
                <div class="skeleton-content">
                  <div class="skeleton-title"></div>
                  <div class="skeleton-meta"></div>
                </div>
              </div>
            </div>
          </div>

          <!-- Error State -->
          <div v-else-if="error" class="modal-error">
            <div class="error-icon">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.5" />
                <path
                  d="M12 8V12"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
                <circle cx="12" cy="16" r="1" fill="currentColor" />
              </svg>
            </div>
            <p>{{ error }}</p>
            <button class="retry-btn" @click="loadVersions">{{ $t('common.tryAgain') }}</button>
          </div>

          <!-- Empty State -->
          <div v-else-if="versions.length === 0" class="modal-empty">
            <div class="empty-icon">
              <svg width="48" height="48" viewBox="0 0 48 48" fill="none">
                <circle
                  cx="24"
                  cy="24"
                  r="18"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-dasharray="4 4"
                />
                <path
                  d="M24 14V24L30 28"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </div>
            <h3>{{ $t('versionHistory.noVersions') }}</h3>
            <p>{{ $t('versionHistory.noVersionsDescription') }}</p>
          </div>

          <!-- Version List -->
          <VersionList v-else :versions="versions" :focus-id="returnTo" @select="selectVersion" />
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
  color: var(--color-text-tertiary);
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

/* Loading Skeleton */
.modal-loading {
  padding: var(--space-5) var(--space-6);
}

.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.skeleton-item {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  padding: var(--space-3) var(--space-4);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
}

.skeleton-badge {
  width: 56px;
  height: 24px;
  background: var(--color-border-subtle);
  border-radius: var(--radius-sm);
  animation: skeleton-pulse 1.8s ease-in-out infinite;
}

.skeleton-content {
  flex: 1;
}

.skeleton-title {
  width: 60%;
  height: 14px;
  margin-bottom: var(--space-2);
  background: var(--color-border-subtle);
  border-radius: var(--radius-sm);
  animation: skeleton-pulse 1.8s ease-in-out infinite;
  animation-delay: 0.15s;
}

.skeleton-meta {
  width: 40%;
  height: 10px;
  background: var(--color-border-subtle);
  border-radius: var(--radius-sm);
  animation: skeleton-pulse 1.8s ease-in-out infinite;
  animation-delay: 0.3s;
}

@keyframes skeleton-pulse {
  0%,
  100% {
    opacity: 0.4;
  }
  50% {
    opacity: 0.8;
  }
}

/* Error State — grounded, clear, actionable */
.modal-error {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  align-items: center;
  padding: var(--space-12) var(--space-8);
  text-align: center;
}

.error-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  color: var(--color-error);
  background: var(--color-error-subtle);
  border-radius: var(--radius-full);
}

.modal-error p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-secondary);
}

.retry-btn {
  padding: var(--space-2) var(--space-5);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-accent);
  cursor: pointer;
  background: var(--color-accent-subtle);
  border: 1px solid var(--color-accent-muted);
  border-radius: var(--radius-md);
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast);
}

.retry-btn:hover {
  background: var(--color-accent-muted);
  border-color: var(--color-accent);
}

.retry-btn:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

/* Empty State */
.modal-empty {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  align-items: center;
  padding: var(--space-12) var(--space-8);
  text-align: center;
}

.empty-icon {
  margin-bottom: var(--space-2);
  color: var(--color-text-tertiary);
  opacity: 0.4;
}

.modal-empty h3 {
  margin: 0;
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--color-text-primary);
}

.modal-empty p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-tertiary);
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
