<script setup lang="ts">
/**
 * A task bar (or milestone diamond) with its resize handles and its label.
 * The bar is a button: it takes focus and the arrow keys move it.
 */
import type { StyleValue } from 'vue';
import type { DragMode, GanttBar } from './ganttModel';

defineProps<{
  bar: GanttBar;
  title: string;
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
}>();
</script>

<template>
  <button
    type="button"
    class="gantt-bar"
    :class="{
      'gantt-bar--milestone': bar.milestone,
      'gantt-bar--critical': critical,
      'gantt-bar--moving': moving,
    }"
    :style="barStyle"
    :aria-label="barLabel"
    aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight"
    :aria-busy="busy"
    data-testid="gantt-bar"
    @pointerdown="emit('barPointerdown', $event, 'move')"
    @keydown="emit('barKeydown', $event)"
  >
    <template v-if="!bar.milestone">
      <span
        class="gantt-bar__handle gantt-bar__handle--start"
        aria-hidden="true"
        @pointerdown.stop="emit('barPointerdown', $event, 'start')"
      ></span>
      <span
        class="gantt-bar__handle gantt-bar__handle--end"
        aria-hidden="true"
        @pointerdown.stop="emit('barPointerdown', $event, 'end')"
      ></span>
    </template>
  </button>
  <span class="gantt-bar__label" :style="labelStyle" aria-hidden="true">
    {{ title }}
    <span v-if="bar.progress !== null" class="gantt-bar__progress"
      >{{ Math.round(bar.progress) }}%</span
    >
  </span>
</template>

<style scoped>
/* Bars: tinted fill, solid progress, border in the bar colour */
.gantt-bar {
  position: absolute;
  top: 9px;
  z-index: 2;
  height: 18px;
  padding: 0;
  background:
    linear-gradient(
      to right,
      var(--bar-colour) var(--bar-progress),
      transparent var(--bar-progress)
    ),
    color-mix(in srgb, var(--bar-colour) 30%, var(--color-surface));
  border: 1px solid var(--bar-colour);
  border-radius: var(--radius-sm);
  cursor: grab;
  touch-action: none;
}

.gantt-bar:active {
  cursor: grabbing;
}

.gantt-bar:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

.gantt-bar--critical {
  box-shadow: 0 0 0 2px var(--color-error);
}

.gantt-bar--moving {
  opacity: 0.85;
}

.gantt-bar--milestone {
  width: 14px;
  height: 14px;
  top: 11px;
  background: var(--bar-colour);
  border-radius: 2px;
  transform: rotate(45deg);
}

.gantt-bar__handle {
  position: absolute;
  top: -1px;
  bottom: -1px;
  width: 8px;
  cursor: ew-resize;
}

.gantt-bar__handle--start {
  left: -4px;
}

.gantt-bar__handle--end {
  right: -4px;
}

.gantt-bar__progress {
  margin-left: var(--space-2);
  color: var(--color-text-tertiary);
  font-variant-numeric: tabular-nums;
}

.gantt-bar__label {
  position: absolute;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  height: 100%;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  white-space: nowrap;
  pointer-events: none;
}

@media (prefers-reduced-motion: no-preference) {
  .gantt-bar {
    transition: box-shadow var(--transition-fast);
  }
}
</style>
