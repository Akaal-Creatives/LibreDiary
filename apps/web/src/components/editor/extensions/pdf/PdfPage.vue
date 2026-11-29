<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type * as Y from 'yjs';
import AnnotationLayer from '@/components/annotations/AnnotationLayer.vue';
import { useAnnotationSync } from '@/components/annotations/useAnnotationSync';
import { exportAnnotatedImage } from '@/components/annotations/exportAnnotatedImage';
import type { AnnotationToolState } from '@/components/annotations/types';
import type { PdfHighlightColour } from '@librediary/shared';
import { isRenderCancelled } from './pdfLoader';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from './pdfLoader';
import type { PageBox } from './pdfLayout';
import PdfTextLayer from './PdfTextLayer.vue';
import PdfHighlightLayer from './PdfHighlightLayer.vue';
import PdfHighlightPopover from './PdfHighlightPopover.vue';
import PdfMarginNotes from './PdfMarginNotes.vue';
import { pdfPageTarget } from './pdfEntries';
import { usePdfHighlights } from './usePdfHighlights';

/**
 * One rendered PDF page. Layers, bottom to top: the PDF.js canvas, the
 * highlights, the selectable text, the drawn annotations, the margin notes.
 * The viewer mounts it only for pages in (or near) the visible window.
 */
const props = defineProps<{
  doc: PDFDocumentProxy;
  fileId: string;
  pageNumber: number;
  /** CSS pixels per PDF point. */
  scale: number;
  ydoc: Y.Doc;
  annotating: boolean;
  toolState: AnnotationToolState;
  editable: boolean;
  /** The next click on the page adds a margin note. */
  placingNote: boolean;
  author: string;
}>();

const emit = defineEmits<{ size: [pageNumber: number, box: PageBox]; notePlaced: [] }>();

const { t } = useI18n();

const { annotations, addAnnotation, updateAnnotation, removeAnnotation } = useAnnotationSync({
  ydoc: props.ydoc,
  targetKey: pdfPageTarget(props.fileId, props.pageNumber),
});

const textLayerRef = ref<InstanceType<typeof PdfTextLayer> | null>(null);
const {
  boxes: highlightBoxes,
  openBox,
  openId,
  textReady,
  addFromRange,
  openAt,
  updateHighlight,
  removeHighlight,
} = usePdfHighlights({
  ydoc: props.ydoc,
  fileId: props.fileId,
  pageNumber: props.pageNumber,
  textLayer: textLayerRef,
  author: () => props.author,
});
/** The PDF.js page, once loaded; the text layer renders from it. */
const pdfPage = shallowRef<PDFPageProxy | null>(null);

const canvasRef = ref<HTMLCanvasElement | null>(null);
const layerRef = ref<InstanceType<typeof AnnotationLayer> | null>(null);
const box = ref<PageBox | null>(null);
const renderFailed = ref(false);

const cssWidth = computed(() => (box.value ? box.value.width * props.scale : 0));
const cssHeight = computed(() => (box.value ? box.value.height * props.scale : 0));
const showLayer = computed(() => props.annotating || annotations.value.length > 0);

/** Largest canvas we draw, in pixels; browsers refuse much bigger canvases. */
const MAX_CANVAS_PIXELS = 16_777_216; // 4096 x 4096

let task: RenderTask | null = null;
let destroyed = false;
/** Increases on every render; an older render that wakes up late stops. */
let run = 0;

/** Device pixels per PDF point: sharp on high-density screens, within the canvas limit. */
function pixelScale(base: PageBox): number {
  const wanted = props.scale * (window.devicePixelRatio || 1);
  return Math.min(wanted, Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)));
}

function isStale(myRun: number): boolean {
  return destroyed || myRun !== run;
}

async function draw(canvas: HTMLCanvasElement, myRun: number) {
  const page = await props.doc.getPage(props.pageNumber);
  if (isStale(myRun)) return;
  pdfPage.value = page;
  const base = page.getViewport({ scale: 1 });
  box.value = { width: base.width, height: base.height };
  emit('size', props.pageNumber, box.value);

  const viewport = page.getViewport({ scale: pixelScale(box.value) });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  task = page.render({ canvas, viewport });
  await task.promise;
}

async function render() {
  const myRun = ++run;
  task?.cancel();
  task = null;
  renderFailed.value = false;
  const canvas = canvasRef.value;
  if (!canvas || !(props.scale > 0)) return;
  try {
    await draw(canvas, myRun);
  } catch (error) {
    if (isRenderCancelled(error) || isStale(myRun)) return;
    console.error(`[pdf-block] page ${props.pageNumber} render failed:`, error);
    renderFailed.value = true;
  }
}

watch([canvasRef, () => props.scale, () => props.doc], render);

onBeforeUnmount(() => {
  destroyed = true;
  task?.cancel();
  // Free the canvas memory at once instead of waiting for garbage collection
  if (canvasRef.value) {
    canvasRef.value.width = 0;
    canvasRef.value.height = 0;
  }
});

/** Download this page with its annotations as a PNG. */
async function exportPng(fileStem: string): Promise<boolean> {
  const canvas = canvasRef.value;
  const stage = layerRef.value?.getStage();
  if (!canvas) return false;
  if (!stage) {
    // No annotations on this page: export the page alone
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) return false;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${fileStem}-page-${props.pageNumber}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }
  const blob = await exportAnnotatedImage({
    image: canvas,
    stage,
    fileName: `${fileStem}-page-${props.pageNumber}.png`,
  });
  return blob !== null;
}

/** Highlight this page's part of a text selection. */
function highlightRange(range: Range, colour: PdfHighlightColour): boolean {
  return props.editable && addFromRange(range, colour);
}

const pct = (n: number) => `${n * 100}%`;

defineExpose({ exportPng, highlightRange });
</script>

<template>
  <div class="pdf-page" :data-page="pageNumber">
    <canvas
      ref="canvasRef"
      class="pdf-page__canvas"
      :style="{ width: `${cssWidth}px`, height: `${cssHeight}px` }"
      role="img"
      :aria-label="t('pdfBlock.pageLabel', { page: pageNumber })"
    />
    <PdfHighlightLayer :boxes="highlightBoxes" @open="(id) => (openId = id)" />
    <PdfTextLayer
      v-if="pdfPage"
      ref="textLayerRef"
      :page="pdfPage"
      :scale="scale"
      @ready="textReady"
      @point="openAt"
    />
    <AnnotationLayer
      v-if="showLayer && box"
      ref="layerRef"
      :width="cssWidth"
      :height="cssHeight"
      :annotations="annotations"
      :tool-state="toolState"
      :interactive="annotating"
      @annotation:create="addAnnotation"
      @annotation:update="updateAnnotation"
      @annotation:delete="removeAnnotation"
    />
    <PdfMarginNotes
      :ydoc="ydoc"
      :file-id="fileId"
      :page-number="pageNumber"
      :editable="editable"
      :placing="placingNote"
      :author="author"
      @placed="emit('notePlaced')"
    />
    <PdfHighlightPopover
      v-if="openBox"
      :key="openBox.highlight.id"
      :highlight="openBox.highlight"
      :editable="editable"
      :style="{
        left: pct(Math.min(openBox.rects[0]?.left ?? 0, 0.5)),
        top: pct(Math.min(1, (openBox.rects[0]?.top ?? 0) + (openBox.rects[0]?.height ?? 0))),
      }"
      @update="updateHighlight"
      @delete="removeHighlight"
      @close="openId = null"
    />
    <p v-if="renderFailed" class="pdf-page__error" role="alert">
      {{ t('pdfBlock.pageRenderFailed', { page: pageNumber }) }}
    </p>
  </div>
</template>

<style scoped>
.pdf-page {
  position: relative;
  width: 100%;
  height: 100%;
}

.pdf-page__canvas {
  display: block;
  background: var(--color-surface);
}

.pdf-page__error {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}
</style>
