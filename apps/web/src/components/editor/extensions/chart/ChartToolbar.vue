<script setup lang="ts">
import { useI18n } from 'vue-i18n';

defineProps<{
  sourceLabel: string;
  /** The config form is open, so the actions are hidden. */
  editing: boolean;
  hasData: boolean;
  showTable: boolean;
  isConfigured: boolean;
  editable: boolean;
}>();

const emit = defineEmits<{
  toggleTable: [];
  exportPng: [];
  exportSvg: [];
  refresh: [];
  edit: [];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="chart-toolbar" contenteditable="false">
    <div class="chart-title">
      <span class="chart-label">{{ t('chartBlock.label') }}</span>
      <span v-if="sourceLabel" class="chart-source">{{ sourceLabel }}</span>
    </div>
    <div v-if="!editing" class="chart-actions">
      <template v-if="hasData">
        <button
          type="button"
          class="btn-quiet"
          :aria-pressed="showTable"
          @click="emit('toggleTable')"
        >
          {{ showTable ? t('chartBlock.showChart') : t('chartBlock.showTable') }}
        </button>
        <template v-if="!showTable">
          <button type="button" class="btn-quiet" @click="emit('exportPng')">
            {{ t('chartBlock.exportPng') }}
          </button>
          <button type="button" class="btn-quiet" @click="emit('exportSvg')">
            {{ t('chartBlock.exportSvg') }}
          </button>
        </template>
      </template>
      <button v-if="isConfigured" type="button" class="btn-quiet" @click="emit('refresh')">
        {{ t('chartBlock.refresh') }}
      </button>
      <button v-if="editable" type="button" class="btn-quiet" @click="emit('edit')">
        {{ t('chartBlock.edit') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.chart-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface-raised);
  border-bottom: 1px solid var(--color-border);
}

.chart-title {
  display: flex;
  gap: var(--space-2);
  align-items: baseline;
  min-width: 0;
}

.chart-label {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--color-text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.chart-source {
  overflow: hidden;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chart-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
