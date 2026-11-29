<script setup lang="ts">
/**
 * The Gantt settings bar: one select per property slot. Before a start date
 * property is chosen, only that select shows, as the set-up prompt.
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DatabaseProperty } from '@librediary/shared';
import type { GanttSlot, ResolvedGanttConfig } from './ganttModel';

const props = defineProps<{
  config: ResolvedGanttConfig;
  options: Record<GanttSlot, DatabaseProperty[]>;
}>();

const emit = defineEmits<{
  set: [slot: GanttSlot, propertyId: string];
}>();

const { t } = useI18n();

const LABELS: Record<GanttSlot, string> = {
  start: 'databases.gantt.startDate',
  end: 'databases.gantt.endDate',
  duration: 'databases.gantt.durationDays',
  dependency: 'databases.gantt.dependsOn',
  progress: 'databases.gantt.progress',
  colour: 'databases.gantt.colourBy',
  group: 'databases.gantt.groupBy',
};

/** The slots to show: only the start before it is set; a duration only without an end date. */
const slots = computed<GanttSlot[]>(() => {
  if (!props.config.start) return ['start'];
  const all: GanttSlot[] = [
    'start',
    'end',
    'duration',
    'dependency',
    'progress',
    'colour',
    'group',
  ];
  return props.config.end ? all.filter((s) => s !== 'duration') : all;
});

function onChange(slot: GanttSlot, event: Event) {
  emit('set', slot, (event.target as HTMLSelectElement).value);
}
</script>

<template>
  <div class="gantt-settings" :class="{ 'gantt-settings--prompt': !config.start }">
    <label v-for="slot in slots" :key="slot" class="gantt-field">
      <span class="gantt-field__label">{{ t(LABELS[slot]) }}</span>
      <select class="db-control" :value="config[slot]?.id ?? ''" @change="onChange(slot, $event)">
        <option value="" :disabled="slot === 'start'">
          {{ slot === 'start' ? t('databases.gantt.choose') : t('databases.gantt.none') }}
        </option>
        <option v-for="p in options[slot]" :key="p.id" :value="p.id">{{ p.name }}</option>
      </select>
    </label>
    <p v-if="!config.start" class="gantt-prompt-hint">{{ t('databases.gantt.setupHint') }}</p>
  </div>
</template>

<style scoped>
.gantt-settings {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
  padding: var(--space-2) var(--space-6);
  border-bottom: 1px solid var(--color-border-subtle);
}

.gantt-settings--prompt {
  flex-direction: column;
  justify-content: center;
  padding: var(--space-20) var(--space-6);
  border-bottom: none;
}

.gantt-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.gantt-field__label {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--color-text-tertiary);
}

.gantt-prompt-hint {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}
</style>
