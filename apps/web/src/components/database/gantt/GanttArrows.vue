<script setup lang="ts">
/** The dependency arrows of the rendered rows, in one SVG layer that takes no pointer events. */
defineProps<{
  arrows: ReadonlyArray<{ key: string; d: string; critical: boolean }>;
  width: number;
  height: number;
}>();
</script>

<template>
  <svg class="gantt-arrows" :width="width" :height="height" aria-hidden="true">
    <defs>
      <marker
        id="gantt-arrow"
        viewBox="0 0 6 6"
        refX="5"
        refY="3"
        markerWidth="6"
        markerHeight="6"
        orient="auto"
      >
        <path d="M0,0 L6,3 L0,6 z" class="gantt-arrows__head" />
      </marker>
      <marker
        id="gantt-arrow-critical"
        viewBox="0 0 6 6"
        refX="5"
        refY="3"
        markerWidth="6"
        markerHeight="6"
        orient="auto"
      >
        <path d="M0,0 L6,3 L0,6 z" class="gantt-arrows__head gantt-arrows__head--critical" />
      </marker>
    </defs>
    <path
      v-for="arrow in arrows"
      :key="arrow.key"
      :d="arrow.d"
      class="gantt-arrows__line"
      :class="{ 'gantt-arrows__line--critical': arrow.critical }"
      :marker-end="arrow.critical ? 'url(#gantt-arrow-critical)' : 'url(#gantt-arrow)'"
    />
  </svg>
</template>

<style scoped>
.gantt-arrows {
  position: absolute;
  z-index: 1;
  pointer-events: none;
  overflow: visible;
}

.gantt-arrows__line {
  fill: none;
  stroke: var(--color-border-strong);
  stroke-width: 1.25;
}

.gantt-arrows__line--critical {
  stroke: var(--color-error);
}

.gantt-arrows__head {
  fill: var(--color-border-strong);
}

.gantt-arrows__head--critical {
  fill: var(--color-error);
}
</style>
