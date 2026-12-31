<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import FileStatus from '@/components/FileStatus.vue';
import type { PdfStatus } from './usePdfDocument';

/** The one message a PDF block shows instead of its pages. Nothing when ready. */
const props = defineProps<{ status: PdfStatus }>();
const emit = defineEmits<{ retry: [] }>();

const { t } = useI18n();

type SecureStatus = 'locked' | 'noKey' | 'broken';

const MESSAGES: Record<Exclude<PdfStatus, SecureStatus>, { key: string; alert: boolean } | null> = {
  ready: null,
  unconfigured: { key: 'pdfBlock.notSetUp', alert: false },
  loading: { key: 'pdfBlock.loading', alert: false },
  'no-access': { key: 'pdfBlock.noAccess', alert: false },
  missing: { key: 'pdfBlock.fileMissing', alert: false },
  'not-pdf': { key: 'pdfBlock.notPdf', alert: true },
  error: { key: 'pdfBlock.loadFailed', alert: true },
};

const secure = computed(() =>
  props.status === 'locked' || props.status === 'noKey' || props.status === 'broken'
    ? props.status
    : null
);
const message = computed(() =>
  props.status === 'locked' || props.status === 'noKey' || props.status === 'broken'
    ? null
    : MESSAGES[props.status]
);
</script>

<template>
  <div v-if="secure" class="pdf-state" :role="secure === 'broken' ? 'alert' : 'status'">
    <FileStatus :status="secure" />
  </div>
  <div v-else-if="message" class="pdf-state" :role="message.alert ? 'alert' : 'status'">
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
