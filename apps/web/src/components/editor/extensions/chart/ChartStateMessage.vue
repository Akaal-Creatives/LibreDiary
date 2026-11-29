<script setup lang="ts">
import { useI18n } from 'vue-i18n';

defineProps<{
  /** i18n key of the message. */
  messageKey: string;
  /** Announce at once (role="alert") instead of politely (role="status"). */
  alert: boolean;
  retryable: boolean;
}>();

const emit = defineEmits<{ retry: [] }>();

const { t } = useI18n();
</script>

<template>
  <div class="chart-state" :role="alert ? 'alert' : 'status'">
    {{ t(messageKey) }}
    <button v-if="retryable" type="button" class="btn-quiet" @click="emit('retry')">
      {{ t('chartBlock.retry') }}
    </button>
  </div>
</template>

<style scoped>
.chart-state {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
  justify-content: center;
  margin: 0;
  padding: var(--space-6) var(--space-4);
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
  text-align: center;
}
</style>
