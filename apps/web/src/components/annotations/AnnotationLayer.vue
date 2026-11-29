<script setup lang="ts">
import { computed, ref } from 'vue';
import type Konva from 'konva';
import { ANNOTATION_COORDS_VERSION } from '@librediary/shared';
import type { Annotation, AnnotationToolState, FreehandAnnotation } from './types';
import { toAbsolute, toRelative } from './annotationCoords';

/**
 * Konva overlay for one surface (an image or a PDF page). `annotations` come in
 * page-relative coordinates and every emitted annotation is page-relative too;
 * pixels exist only inside this component, at the displayed `width` x `height`.
 */
const props = defineProps<{
  /** Displayed width in CSS pixels. */
  width: number;
  /** Displayed height in CSS pixels. */
  height: number;
  annotations: Annotation[];
  toolState: AnnotationToolState;
  /** When false, annotations show but pointer events pass through to the content. */
  interactive: boolean;
}>();

const emit = defineEmits<{
  'annotation:create': [annotation: Annotation];
  'annotation:update': [annotation: Annotation];
  'annotation:delete': [annotationId: string];
}>();

// Drawing state
const isDrawing = ref(false);
const currentPoints = ref<number[]>([]);
const drawStart = ref<{ x: number; y: number } | null>(null);
const drawCurrent = ref<{ x: number; y: number } | null>(null);

const size = computed(() => ({ width: props.width, height: props.height }));
const hasSize = computed(() => props.width > 0 && props.height > 0);

const stageConfig = computed(() => ({
  width: props.width,
  height: props.height,
}));

/** Annotations in CSS pixels of the current display size, for drawing. */
const displayAnnotations = computed<Annotation[]>(() => {
  if (!hasSize.value) return [];
  const shown: Annotation[] = [];
  for (const a of props.annotations) {
    // A legacy (pixel) entry nobody migrated must not break the layer for everyone
    if (a.v !== ANNOTATION_COORDS_VERSION) {
      console.warn(`[annotations] skipped ${a.id}: not in relative coordinates`);
      continue;
    }
    shown.push(toAbsolute(a, size.value));
  }
  return shown;
});

function emitCreate(annotation: Annotation) {
  emit('annotation:create', toRelative(annotation, size.value));
}

const stageRef = ref<{ getNode: () => Konva.Stage } | null>(null);

/** The Konva stage, for export. Null until mounted. */
function getStage(): Konva.Stage | null {
  return stageRef.value?.getNode() ?? null;
}

defineExpose({ getStage });

const cursorStyle = computed(() => {
  if (props.toolState.activeTool === 'select') return 'default';
  if (props.toolState.activeTool === 'text') return 'text';
  return 'crosshair';
});

const isDrawingTool = computed(() =>
  ['freehand', 'rectangle', 'ellipse', 'arrow'].includes(props.toolState.activeTool)
);

function generateId(): string {
  return `ann-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A text or pin annotation placed with one click at `pos`. */
function pointAnnotation(tool: 'text' | 'pin', pos: { x: number; y: number }): Annotation {
  const base = { id: generateId(), x: pos.x, y: pos.y, opacity: 1, createdBy: '' };
  const createdAt = new Date().toISOString();
  if (tool === 'text') {
    return {
      ...base,
      type: 'text',
      text: 'Text',
      fontSize: props.toolState.fontSize,
      fill: props.toolState.strokeColour,
      stroke: props.toolState.strokeColour,
      strokeWidth: 0,
      createdAt,
    };
  }
  return {
    ...base,
    type: 'pin',
    comment: '',
    pinNumber: props.annotations.filter((a) => a.type === 'pin').length + 1,
    stroke: props.toolState.strokeColour,
    strokeWidth: props.toolState.strokeWidth,
    createdAt,
  };
}

const isPointTool = computed(
  () => props.toolState.activeTool === 'text' || props.toolState.activeTool === 'pin'
);
const canPlace = computed(
  () => props.interactive && hasSize.value && (isDrawingTool.value || isPointTool.value)
);

function handleStageMouseDown(e: {
  evt: MouseEvent;
  target: { getStage: () => { getPointerPosition: () => { x: number; y: number } | null } };
}) {
  if (!canPlace.value) return;
  const pos = e.target.getStage().getPointerPosition();
  if (!pos) return;

  const tool = props.toolState.activeTool;
  if (tool === 'text' || tool === 'pin') {
    emitCreate(pointAnnotation(tool, pos));
    return;
  }

  isDrawing.value = true;
  drawStart.value = pos;

  if (props.toolState.activeTool === 'freehand') {
    currentPoints.value = [pos.x, pos.y];
  }
}

function handleStageMouseMove(e: {
  evt: MouseEvent;
  target: { getStage: () => { getPointerPosition: () => { x: number; y: number } | null } };
}) {
  if (!isDrawing.value) return;

  const stage = e.target.getStage();
  const pos = stage.getPointerPosition();
  if (!pos) return;

  drawCurrent.value = pos;

  if (props.toolState.activeTool === 'freehand') {
    currentPoints.value = [...currentPoints.value, pos.x, pos.y];
  }
}

function handleStageMouseUp() {
  if (!isDrawing.value || !drawStart.value) return;

  isDrawing.value = false;
  const start = drawStart.value;
  const end = drawCurrent.value ?? start;

  if (props.toolState.activeTool === 'freehand' && currentPoints.value.length > 2) {
    const annotation: Annotation = {
      id: generateId(),
      type: 'freehand',
      x: 0,
      y: 0,
      points: [...currentPoints.value],
      stroke: props.toolState.strokeColour,
      strokeWidth: props.toolState.strokeWidth,
      opacity: 1,
      createdBy: '',
      createdAt: new Date().toISOString(),
    };
    emitCreate(annotation);
  } else if (props.toolState.activeTool === 'rectangle') {
    const width = end.x - start.x;
    const height = end.y - start.y;
    if (Math.abs(width) > 2 || Math.abs(height) > 2) {
      emitCreate({
        id: generateId(),
        type: 'rectangle',
        x: Math.min(start.x, end.x),
        y: Math.min(start.y, end.y),
        width: Math.abs(width),
        height: Math.abs(height),
        stroke: props.toolState.strokeColour,
        strokeWidth: props.toolState.strokeWidth,
        fill: props.toolState.fillColour,
        opacity: props.toolState.fillOpacity,
        createdBy: '',
        createdAt: new Date().toISOString(),
      });
    }
  } else if (props.toolState.activeTool === 'ellipse') {
    const radiusX = Math.abs(end.x - start.x) / 2;
    const radiusY = Math.abs(end.y - start.y) / 2;
    if (radiusX > 1 || radiusY > 1) {
      emitCreate({
        id: generateId(),
        type: 'ellipse',
        x: (start.x + end.x) / 2,
        y: (start.y + end.y) / 2,
        radiusX,
        radiusY,
        stroke: props.toolState.strokeColour,
        strokeWidth: props.toolState.strokeWidth,
        fill: props.toolState.fillColour,
        opacity: props.toolState.fillOpacity,
        createdBy: '',
        createdAt: new Date().toISOString(),
      });
    }
  } else if (props.toolState.activeTool === 'arrow') {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
      emitCreate({
        id: generateId(),
        type: 'arrow',
        x: 0,
        y: 0,
        points: [start.x, start.y, end.x, end.y],
        stroke: props.toolState.strokeColour,
        strokeWidth: props.toolState.strokeWidth,
        opacity: 1,
        createdBy: '',
        createdAt: new Date().toISOString(),
      });
    }
  }

  currentPoints.value = [];
  drawStart.value = null;
  drawCurrent.value = null;
}

// Konva configs for each annotation type
function freehandConfig(ann: FreehandAnnotation) {
  return {
    points: ann.points,
    stroke: ann.stroke,
    strokeWidth: ann.strokeWidth,
    opacity: ann.opacity,
    lineCap: 'round' as const,
    lineJoin: 'round' as const,
    tension: 0.5,
    globalCompositeOperation: 'source-over' as const,
  };
}

function rectConfig(ann: Annotation & { type: 'rectangle' }) {
  return {
    x: ann.x,
    y: ann.y,
    width: ann.width,
    height: ann.height,
    stroke: ann.stroke,
    strokeWidth: ann.strokeWidth,
    fill: ann.fill,
    opacity: ann.opacity,
    cornerRadius: 2,
  };
}

function ellipseConfig(ann: Annotation & { type: 'ellipse' }) {
  return {
    x: ann.x,
    y: ann.y,
    radiusX: ann.radiusX,
    radiusY: ann.radiusY,
    stroke: ann.stroke,
    strokeWidth: ann.strokeWidth,
    fill: ann.fill,
    opacity: ann.opacity,
  };
}

function arrowConfig(ann: Annotation & { type: 'arrow' }) {
  return {
    points: ann.points,
    stroke: ann.stroke,
    strokeWidth: ann.strokeWidth,
    opacity: ann.opacity,
    pointerLength: 10,
    pointerWidth: 8,
    fill: ann.stroke,
  };
}

function textConfig(ann: Annotation & { type: 'text' }) {
  return {
    x: ann.x,
    y: ann.y,
    text: ann.text,
    fontSize: ann.fontSize,
    fill: ann.fill,
    opacity: ann.opacity,
  };
}

function pinGroupConfig(ann: Annotation & { type: 'pin' }) {
  return {
    x: ann.x,
    y: ann.y,
  };
}

function pinMarkerConfig(ann: Annotation & { type: 'pin' }) {
  return {
    radius: 12,
    fill: ann.stroke,
    opacity: ann.opacity,
    stroke: '#ffffff',
    strokeWidth: 2,
  };
}

function pinNumberConfig(ann: Annotation & { type: 'pin' }) {
  return {
    text: String(ann.pinNumber),
    fontSize: 11,
    fontStyle: 'bold',
    fill: '#ffffff',
    width: 24,
    height: 24,
    align: 'center',
    verticalAlign: 'middle',
    offsetX: 12,
    offsetY: 12,
  };
}

// Current drawing preview config
const previewLineConfig = computed(() => {
  if (props.toolState.activeTool !== 'freehand' || currentPoints.value.length < 2) return null;
  return {
    points: currentPoints.value,
    stroke: props.toolState.strokeColour,
    strokeWidth: props.toolState.strokeWidth,
    opacity: 0.6,
    lineCap: 'round' as const,
    lineJoin: 'round' as const,
    tension: 0.5,
    dash: [8, 4],
  };
});
</script>

<template>
  <div
    v-if="hasSize"
    class="annotation-layer"
    :class="{ 'annotation-layer--idle': !interactive }"
    :style="{ width: `${width}px`, height: `${height}px`, cursor: cursorStyle }"
  >
    <v-stage
      ref="stageRef"
      data-testid="konva-stage"
      :config="stageConfig"
      @mousedown="handleStageMouseDown"
      @mousemove="handleStageMouseMove"
      @mouseup="handleStageMouseUp"
      @touchstart="handleStageMouseDown"
      @touchmove="handleStageMouseMove"
      @touchend="handleStageMouseUp"
    >
      <v-layer>
        <!-- Existing annotations -->
        <template v-for="ann in displayAnnotations" :key="ann.id">
          <!-- Freehand -->
          <v-line v-if="ann.type === 'freehand'" :config="freehandConfig(ann)" />

          <!-- Rectangle -->
          <v-rect v-else-if="ann.type === 'rectangle'" :config="rectConfig(ann)" />

          <!-- Ellipse -->
          <v-ellipse v-else-if="ann.type === 'ellipse'" :config="ellipseConfig(ann)" />

          <!-- Arrow -->
          <v-arrow v-else-if="ann.type === 'arrow'" :config="arrowConfig(ann)" />

          <!-- Text -->
          <v-text v-else-if="ann.type === 'text'" :config="textConfig(ann)" />

          <!-- Pin comment -->
          <v-group v-else-if="ann.type === 'pin'" :config="pinGroupConfig(ann)">
            <v-circle :config="pinMarkerConfig(ann)" />
            <v-text :config="pinNumberConfig(ann)" />
          </v-group>
        </template>

        <!-- Drawing preview (current stroke in progress) -->
        <v-line v-if="previewLineConfig" :config="previewLineConfig" />
      </v-layer>
    </v-stage>
  </div>
</template>

<style scoped>
.annotation-layer {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 10;
  pointer-events: auto;
  user-select: none;
}

.annotation-layer--idle {
  pointer-events: none;
}
</style>
