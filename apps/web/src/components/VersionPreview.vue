<script setup lang="ts">
/** What one version holds, with the choice to bring it back. */
import { computed, onMounted, ref } from 'vue';
import type { PageVersion } from '@/services';
import type { VersionContent } from '@/services/version-content';

const props = defineProps<{
  version: PageVersion;
  /** Null while the version is on its way. */
  content: VersionContent | null;
  failed: boolean;
  access: 'ready' | 'read-only' | 'unavailable';
  restoring: boolean;
}>();

const emit = defineEmits<{ back: []; restore: [] }>();

const heading = ref<HTMLElement | null>(null);
// The list entry that had the focus is gone
onMounted(() => heading.value?.focus());

const text = computed(() => (props.content?.kind === 'text' ? props.content : null));

/** Why there is no text to show, as a locale key. */
const absent = computed(() => {
  if (props.failed) return 'versionHistory.failedToLoad';
  if (!props.content) return 'common.loading';
  if (props.content.kind === 'locked') return 'versionHistory.locked';
  if (props.content.kind === 'text') return null;
  // Only an editor gets the state of an older version
  return props.access === 'read-only' && !props.version.hasSavedText
    ? 'versionHistory.editorsOnly'
    : 'versionHistory.unreadable';
});

const advice = computed(() => {
  if (props.access === 'unavailable') return 'versionHistory.restoreUnavailable';
  return props.access === 'ready' && text.value?.restorable ? 'versionHistory.replaceNote' : null;
});

// Shown, and disabled, while the version is on its way
const offersRestore = computed(
  () => props.access === 'ready' && (!props.content || !!text.value?.restorable)
);
</script>

<template>
  <div class="version-preview">
    <h3 ref="heading" class="preview-title" tabindex="-1">
      v{{ version.version }} · {{ version.title }}
    </h3>
    <p v-if="!version.hasSavedText" class="preview-note">{{ $t('versionHistory.olderNote') }}</p>
    <p v-if="absent" class="preview-note">{{ $t(absent) }}</p>
    <template v-else-if="text">
      <pre
        v-if="text.text"
        class="preview-text"
        tabindex="0"
        :aria-label="$t('versionHistory.previewLabel')"
        >{{ text.text }}</pre>
      <p v-else class="preview-note">{{ $t('versionHistory.previewEmpty') }}</p>
      <p v-if="!text.restorable" class="preview-note">{{ $t('versionHistory.cannotRestore') }}</p>
    </template>
    <p v-if="advice" class="preview-note">{{ $t(advice) }}</p>
    <div class="preview-actions">
      <button type="button" data-test="back" @click="emit('back')">{{ $t('common.back') }}</button>
      <button
        v-if="offersRestore"
        type="button"
        data-test="restore"
        :disabled="!content"
        :aria-disabled="restoring"
        @click="emit('restore')"
      >
        {{ $t('versionHistory.restoreVersion') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.version-preview {
  padding: var(--space-4) var(--space-5);
  overflow-y: auto;
}

.preview-title {
  margin: 0 0 var(--space-3);
  font-size: var(--text-base);
  color: var(--color-text-primary);
}

.preview-note {
  margin: 0 0 var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.preview-text {
  max-height: 14rem;
  padding: var(--space-3);
  margin: 0 0 var(--space-3);
  overflow: auto;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  white-space: pre-wrap;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.preview-actions {
  display: flex;
  gap: var(--space-3);
  justify-content: flex-end;
}

.preview-actions button {
  padding: var(--space-2) var(--space-5);
  font: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
}

.preview-actions button:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

.preview-actions button:disabled,
.preview-actions button[aria-disabled='true'] {
  cursor: not-allowed;
  opacity: 0.6;
}
</style>
