<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PdfStatus } from './usePdfDocument';

/** The one message a PDF block shows instead of its pages. Nothing when ready. */
const props = defineProps<{ status: PdfStatus }>();
const emit = defineEmits<{ retry: [] }>();

const { t } = useI18n();

const message = computed<{ key: string; alert: boolean } | null>(() => {
  switch (props.status) {
    case 'ready':
      return null;
    case 'unconfigured':
      return { key: 'pdfBlock.notSetUp', alert: false };
    case 'loading':
      return { key: 'pdfBlock.loading', alert: false };
    case 'no-access':
      return { key: 'pdfBlock.noAccess', alert: false };
    case 'missing':
      return { key: 'pdfBlock.fileMissing', alert: false };
    case 'not-pdf':
      return { key: 'pdfBlock.notPdf', alert: true };
    case 'error':
      return { key: 'pdfBlock.loadFailed', alert: true };
    default: {
      const unknown: never = props.status;
      throw new Error(`Unknown PDF status: ${String(unknown)}`);
    }
  }
});
</script>

<template>
  <div v-if="message" class="pdf-state" :role="message.alert ? 'alert' : 'status'">
    {{ t(message.key) }}
    <button v-if="status === 'error'" type="button" class="btn-quiet" @click="emit('retry')">
      {{ t('pdfBlock.retry') }}
    </button>
  </div>
</template>

<style scoped>
.pdf-state {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
  justify-content: center;
  padding: var(--space-6) var(--space-4);
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
  text-align: center;
}
</style>
