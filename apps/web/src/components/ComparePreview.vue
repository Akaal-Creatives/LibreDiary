<script setup lang="ts">
/** The page that the choices make, read-only. Null while a difference has no choice. */
import { useI18n } from 'vue-i18n';
import CompareBlock from './CompareBlock.vue';

defineProps<{ blocks: string[] | null }>();

const { t } = useI18n();
</script>

<template>
  <section class="preview" data-test="preview" aria-labelledby="preview-title">
    <h3 id="preview-title" class="preview-title">{{ t('compare.previewTitle') }}</h3>
    <p v-if="!blocks" class="note">{{ t('compare.previewWaiting') }}</p>
    <template v-else>
      <CompareBlock v-for="(block, index) in blocks" :key="index" :block="block" />
    </template>
  </section>
</template>

<style scoped>
.preview {
  padding: var(--space-4);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-lg);
}

.preview-title {
  margin: 0 0 var(--space-3);
  font-size: var(--text-lg);
}

.note {
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}
</style>
