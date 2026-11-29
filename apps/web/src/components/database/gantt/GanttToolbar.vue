<script setup lang="ts">
/** The Gantt toolbar: today, zoom, the critical path switch and PNG export. */
import { useI18n } from 'vue-i18n';
import type { GanttZoom } from '@librediary/shared';
import { ZOOMS } from './ganttModel';

defineProps<{
  zoom: GanttZoom;
  /** null when no dependency property is set: there is no critical path to show. */
  criticalPath: boolean | null;
  canExport: boolean;
}>();

const emit = defineEmits<{
  today: [];
  zoom: [zoom: GanttZoom];
  criticalPath: [show: boolean];
  export: [];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="gantt-toolbar">
    <button type="button" class="gantt-btn" @click="emit('today')">
      {{ t('databases.gantt.today') }}
    </button>
    <div class="gantt-zoom" role="group" :aria-label="t('databases.gantt.zoom')">
      <button
        v-for="z in ZOOMS"
        :key="z"
        type="button"
        class="gantt-zoom__btn"
        :class="{ active: zoom === z }"
        :aria-pressed="zoom === z"
        @click="emit('zoom', z)"
      >
        {{ t(`databases.gantt.zoomLevels.${z}`) }}
      </button>
    </div>
    <label v-if="criticalPath !== null" class="gantt-toggle">
      <input
        type="checkbox"
        :checked="criticalPath"
        @change="emit('criticalPath', ($event.target as HTMLInputElement).checked)"
      />
      {{ t('databases.gantt.criticalPath') }}
    </label>
    <span class="gantt-toolbar__spacer"></span>
    <button type="button" class="gantt-btn" :disabled="!canExport" @click="emit('export')">
      {{ t('databases.gantt.exportPng') }}
    </button>
  </div>
</template>

<style scoped>
.gantt-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-6);
  border-bottom: 1px solid var(--color-border-subtle);
}

.gantt-toolbar__spacer {
  flex: 1;
}

.gantt-btn {
  padding: var(--space-1) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-secondary);
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition:
    background var(--transition-fast),
    color var(--transition-fast);
}

.gantt-btn:hover:not(:disabled) {
  background: var(--color-hover);
  color: var(--color-text-primary);
}

.gantt-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.gantt-zoom {
  display: flex;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.gantt-zoom__btn {
  padding: var(--space-1) var(--space-3);
  font-family: inherit;
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--color-text-tertiary);
  background: transparent;
  border: none;
  cursor: pointer;
}

.gantt-zoom__btn + .gantt-zoom__btn {
  border-left: 1px solid var(--color-border);
}

.gantt-zoom__btn.active {
  color: var(--color-text-primary);
  background: var(--color-active);
}

.gantt-btn:focus-visible,
.gantt-zoom__btn:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.gantt-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  cursor: pointer;
}
</style>
