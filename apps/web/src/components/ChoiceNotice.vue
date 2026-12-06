<script setup lang="ts">
/** The notice of a page that waits for a choice: what to do, one button, and a way to close it. */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

const props = defineProps<{
  showBanner: boolean;
  canOpen: boolean;
  loading: boolean;
  message: string | null;
}>();

const emit = defineEmits<{ open: [event: Event]; dismiss: [] }>();

const { t } = useI18n();

const openLabel = computed(() =>
  props.loading ? t('compare.loading') : t('compare.bannerAction')
);
const visible = computed(() => props.showBanner || !!props.message);
</script>

<template>
  <div v-if="visible" class="choice-notice" role="status">
    <p v-if="showBanner">{{ t('compare.bannerText') }}</p>
    <p v-if="message" data-test="notice-message">{{ message }}</p>
    <div v-if="showBanner" class="choice-actions">
      <button
        v-if="canOpen"
        type="button"
        class="choice-button"
        data-test="open-compare"
        :disabled="loading"
        @click="emit('open', $event)"
      >
        {{ openLabel }}
      </button>
      <button type="button" class="choice-button" data-test="dismiss" @click="emit('dismiss')">
        {{ t('compare.bannerDismiss') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.choice-notice {
  padding: var(--space-4);
  margin: 0 var(--space-4) var(--space-4);
  font-size: var(--text-base);
  color: var(--color-text-primary);
  background: var(--color-warning-subtle);
  border-radius: var(--radius-md);
}

.choice-notice p {
  margin: 0;
}

.choice-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.choice-button {
  padding: var(--space-3) var(--space-5);
  font: inherit;
  color: var(--color-text-primary);
  cursor: pointer;
  background: var(--color-surface);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  min-block-size: 2.75rem;
}

.choice-button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
