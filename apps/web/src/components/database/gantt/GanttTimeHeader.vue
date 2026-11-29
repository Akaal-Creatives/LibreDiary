<script setup lang="ts">
/** The sticky two-row time header: months or years above, days, weeks, months or quarters below. */
import { useI18n } from 'vue-i18n';
import { LIST_WIDTH, type Tick } from './ganttModel';

const props = defineProps<{
  ticks: { major: Tick[]; minor: Tick[] };
  rangeStart: number;
  dayWidth: number;
  /** The day to mark as today, or null to mark none. */
  today: number | null;
  width: number;
}>();

const { t } = useI18n();

function tickStyle(tick: Tick) {
  return {
    left: `${LIST_WIDTH + (tick.day - props.rangeStart) * props.dayWidth}px`,
    width: `${tick.span * props.dayWidth}px`,
  };
}
</script>

<template>
  <div class="gantt-header" :style="{ width: `${width}px` }">
    <div class="gantt-header__corner">{{ t('databases.gantt.task') }}</div>
    <div
      v-for="tick in ticks.major"
      :key="`M${tick.day}`"
      class="gantt-tick gantt-tick--major"
      :style="tickStyle(tick)"
    >
      <span class="gantt-tick__label">{{ tick.label }}</span>
    </div>
    <div
      v-for="tick in ticks.minor"
      :key="`m${tick.day}`"
      class="gantt-tick gantt-tick--minor"
      :class="{ 'gantt-tick--today': tick.day === today }"
      :style="tickStyle(tick)"
    >
      {{ tick.label }}
    </div>
  </div>
</template>

<style scoped>
.gantt-header {
  position: sticky;
  top: 0;
  z-index: 4;
  height: var(--gantt-header-height);
  background: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
}

.gantt-header__corner {
  position: sticky;
  left: 0;
  z-index: 2;
  display: flex;
  align-items: flex-end;
  width: var(--gantt-list-width);
  height: 100%;
  padding: 0 var(--space-3) var(--space-1);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-tertiary);
  background: var(--color-surface);
  border-right: 1px solid var(--color-border);
}

.gantt-tick {
  position: absolute;
  white-space: nowrap;
}

.gantt-tick--major {
  top: 0;
  height: calc(var(--gantt-header-height) / 2);
  border-left: 1px solid var(--color-border-subtle);
}

.gantt-tick__label {
  position: sticky;
  left: calc(var(--gantt-list-width) + var(--space-2));
  display: inline-block;
  padding: var(--space-1) var(--space-2);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-primary);
}

.gantt-tick--minor {
  overflow: hidden;
  top: calc(var(--gantt-header-height) / 2);
  height: calc(var(--gantt-header-height) / 2);
  padding: var(--space-1) var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
  border-left: 1px solid var(--color-border-subtle);
}

.gantt-tick--today {
  color: var(--color-accent);
  font-weight: 600;
}
</style>
