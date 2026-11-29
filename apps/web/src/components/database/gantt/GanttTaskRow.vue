<script setup lang="ts">
/**
 * One row of the Gantt view: a group header, or a task with its sticky name
 * cell, the dependency button and its bar.
 */
import { computed, type StyleValue } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DragMode, GanttListItem } from './ganttModel';
import GanttBarButton from './GanttBarButton.vue';

const props = defineProps<{
  item: GanttListItem;
  showDependencies: boolean;
  barStyle: StyleValue;
  labelStyle: StyleValue;
  barLabel: string;
  critical: boolean;
  moving: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  barPointerdown: [event: PointerEvent, mode: DragMode];
  barKeydown: [event: KeyboardEvent];
  editDependencies: [];
}>();

const { t } = useI18n();

const title = computed(() => (props.item.kind === 'task' ? props.item.title : ''));
const bar = computed(() => (props.item.kind === 'task' ? props.item.bar : null));
const shownTitle = computed(() => title.value || t('databases.gantt.untitled'));
const editLabel = computed(() => t('databases.gantt.editDependencies', { task: shownTitle.value }));
const depCount = computed(() => bar.value?.deps.length ?? 0);
</script>

<template>
  <div v-if="item.kind === 'group'" class="gantt-row gantt-row--group" data-testid="gantt-row">
    <div class="gantt-row__name gantt-row__name--group">
      {{ item.label }} <span class="gantt-row__count">{{ item.count }}</span>
    </div>
  </div>
  <div v-else class="gantt-row" data-testid="gantt-row">
    <div class="gantt-row__name">
      <span class="gantt-row__title">{{ shownTitle }}</span>
      <span v-if="!bar" class="gantt-row__nodate">{{ t('databases.gantt.noDate') }}</span>
      <button
        v-if="showDependencies"
        type="button"
        class="gantt-row__deps"
        :aria-label="editLabel"
        :title="editLabel"
        @click="emit('editDependencies')"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M2 3.5H6.5V10.5H12M12 10.5L10 8.5M12 10.5L10 12.5"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span v-if="depCount">{{ depCount }}</span>
      </button>
    </div>

    <GanttBarButton
      v-if="bar"
      :bar="bar"
      :title="title"
      :bar-style="barStyle"
      :label-style="labelStyle"
      :bar-label="barLabel"
      :critical="critical"
      :moving="moving"
      :busy="busy"
      @bar-pointerdown="(event, mode) => emit('barPointerdown', event, mode)"
      @bar-keydown="(event) => emit('barKeydown', event)"
    />
  </div>
</template>

<style scoped>
.gantt-row {
  position: absolute;
  left: 0;
  height: var(--gantt-row-height);
  border-bottom: 1px solid var(--color-border-subtle);
}

.gantt-row--group {
  background: var(--color-surface-sunken);
}

.gantt-row__name {
  position: sticky;
  left: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: var(--gantt-list-width);
  /* Cover the row's bottom border too, so arrows that run along it stay hidden */
  height: calc(100% + 1px);
  padding: 0 var(--space-2) 0 var(--space-3);
  border-bottom: 1px solid var(--color-border-subtle);
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-surface);
  border-right: 1px solid var(--color-border);
}

.gantt-row__name--group {
  font-weight: 600;
  background: var(--color-surface-sunken);
}

.gantt-row__count {
  font-weight: 400;
  color: var(--color-text-tertiary);
}

.gantt-row__title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gantt-row__nodate {
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

.gantt-row__deps {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 28px;
  height: 28px;
  padding: 0 var(--space-1);
  font-family: inherit;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.gantt-row__deps:hover {
  color: var(--color-text-primary);
  background: var(--color-hover);
}

.gantt-row__deps:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}
</style>
