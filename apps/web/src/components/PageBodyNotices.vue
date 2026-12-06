<script lang="ts">
/**
 * How the page body was loaded. Only `edit` saves. `changed`: a save was
 * refused because the page changed elsewhere. `outdated`: the server refused the
 * sync twice, so the app must be loaded again. `unavailable`: offline with
 * no stored content. `unconverted`: the text exists only as Yjs state, which
 * this editor cannot show.
 */
export type BodyMode =
  | 'edit'
  | 'offline'
  | 'unavailable'
  | 'locked'
  | 'unsupported'
  | 'unconverted'
  | 'changed'
  | 'outdated';
</script>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { HeldText } from '@/composables/useHeldPageText';

const props = defineProps<{
  mode: BodyMode | null;
  /** Text that exists only on this device. */
  held: HeldText[];
  /** The member can read the page but not change it. */
  readOnly?: boolean;
}>();

const emit = defineEmits<{ dismiss: [entry: HeldText]; showCurrent: [] }>();

const { t } = useI18n();

const message = computed(() => {
  if (!props.mode || props.mode === 'edit' || props.mode === 'changed') return null;
  if (props.mode === 'unavailable') return t('offline.pageUnavailable');
  // A member who can edit has to open it once; a viewer cannot do that
  if (props.mode === 'unconverted' && props.readOnly) return t('pageBody.unconvertedViewer');
  return t(`pageBody.${props.mode}`);
});
</script>

<template>
  <div v-if="mode === 'changed'" class="body-notice" role="alert">
    <p>{{ t('pageBody.changedElsewhere') }}</p>
    <button
      type="button"
      class="notice-action"
      data-test="show-current"
      @click="emit('showCurrent')"
    >
      {{ t('pageBody.showCurrent') }}
    </button>
  </div>
  <section v-for="(entry, index) in held" :key="index" class="body-notice held-text" role="alert">
    <p>{{ entry.draftId ? t('pageBody.unsentDraft') : t('pageBody.deviceCopy') }}</p>
    <pre tabindex="0" :aria-label="t('pageBody.heldLabel')">{{ entry.text }}</pre>
    <button type="button" @click="emit('dismiss', entry)">
      {{ entry.draftId ? t('pageBody.discard') : t('pageBody.hide') }}
    </button>
  </section>
  <p v-if="readOnly" class="body-notice" role="alert">{{ t('pageBody.readOnly') }}</p>
  <p v-if="message" class="body-notice" role="alert">{{ message }}</p>
</template>

<style scoped>
.body-notice {
  padding: var(--space-3) var(--space-4);
  margin: 0 var(--space-4) var(--space-4);
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-warning-subtle);
  border-radius: var(--radius-md);
}

.notice-action {
  margin-top: var(--space-2);
}

.held-text pre {
  max-height: 12rem;
  padding: var(--space-3);
  margin: var(--space-2) 0;
  overflow: auto;
  font-family: var(--font-mono);
  white-space: pre-wrap;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.body-notice button {
  padding: var(--space-2) var(--space-4);
  font: inherit;
  color: var(--color-text-primary);
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
}
</style>
