<script setup lang="ts">
/** What one saved copy holds, with the two ways to bring it back. */
import { computed, defineAsyncComponent } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SavedCopySummary } from '@/services/pages.service';
import type { SavedCopyContent } from '@/services/saved-copy';
import { savedCopyName } from '@/utils/savedCopyName';
import { usePreviewContent } from '@/composables/usePreviewContent';

// The editor's own node views, read-only: callouts, tables, maths and images look as in the page
const TiptapEditor = defineAsyncComponent(() => import('@/components/editor/TiptapEditor.vue'));

const props = defineProps<{
  copy: SavedCopySummary;
  /** Null while the copy is on its way. */
  content: SavedCopyContent | null;
  failed: boolean;
  /** `ready`: the live page can take the copy. */
  access: 'ready' | 'read-only' | 'not-live';
  restoring: boolean;
}>();

const emit = defineEmits<{ back: []; compare: []; replace: [] }>();

const { t } = useI18n();

const { text, absent } = usePreviewContent(
  props,
  { failed: 'savedCopies.failedToRead', locked: 'savedCopies.locked' },
  (content) =>
    content.kind === 'unreadable' && content.why === 'editors-only'
      ? 'savedCopies.editorsOnly'
      : 'savedCopies.unreadable'
);
const restorable = computed(() => !!text.value?.blocks);

const advice = computed(() => {
  if (!text.value) return null;
  if (props.access === 'read-only') return 'savedCopies.readOnly';
  if (props.access === 'not-live') return 'savedCopies.notLive';
  return restorable.value ? 'savedCopies.restoreNote' : 'savedCopies.cannotRestore';
});

const offersRestore = computed(() => props.access === 'ready' && restorable.value);
</script>

<template>
  <div class="version-preview">
    <h3 ref="heading" class="preview-title" tabindex="-1">{{ savedCopyName(copy, t) }}</h3>
    <p v-if="absent" class="preview-note">{{ t(absent) }}</p>
    <template v-else-if="text">
      <div
        v-if="text.html && text.text"
        class="preview-page"
        role="region"
        tabindex="0"
        data-test="preview-page"
        :aria-label="t('savedCopies.previewLabel')"
      >
        <TiptapEditor :model-value="text.html" :editable="false" raw-read-only />
      </div>
      <pre
        v-else-if="text.text"
        class="preview-text"
        tabindex="0"
        :aria-label="t('savedCopies.previewLabel')"
        >{{ text.text }}</pre>
      <p v-else class="preview-note">{{ t('savedCopies.previewEmpty') }}</p>
    </template>
    <p v-if="advice" class="preview-note" data-test="advice">{{ t(advice) }}</p>
    <div class="preview-actions">
      <button type="button" data-test="back" @click="emit('back')">{{ t('common.back') }}</button>
      <template v-if="offersRestore">
        <button
          type="button"
          data-test="compare"
          :aria-disabled="restoring"
          @click="!restoring && emit('compare')"
        >
          {{ t('savedCopies.compare') }}
        </button>
        <button
          type="button"
          data-test="replace"
          :aria-disabled="restoring"
          @click="!restoring && emit('replace')"
        >
          {{ t('savedCopies.replace') }}
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped src="./version-preview.css"></style>

<style scoped>
.preview-page {
  max-height: 20rem;
  padding: var(--space-3);
  margin: 0 0 var(--space-3);
  overflow: auto;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.preview-page:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}
</style>
