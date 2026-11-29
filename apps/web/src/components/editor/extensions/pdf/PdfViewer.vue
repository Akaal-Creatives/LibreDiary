<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ComponentPublicInstance } from 'vue';
import { useI18n } from 'vue-i18n';
import type * as Y from 'yjs';
import type { AnnotationToolState } from '@/components/annotations/types';
import AnnotationToolbar from '@/components/annotations/AnnotationToolbar.vue';
import PdfPage from './PdfPage.vue';
import type { PDFDocumentProxy } from './pdfLoader';
import { currentPage, layoutPages, pageScale, pagesToRender, totalHeight } from './pdfLayout';
import type { PageBox } from './pdfLayout';

/**
 * The scrolling page column of a loaded PDF. Only the pages in and near the
 * visible window mount a PdfPage (canvas + annotation layer); the others are
 * empty boxes of the right size.
 */
const props = defineProps<{
  doc: PDFDocumentProxy;
  fileId: string;
  fileName: string;
  pageBoxes: PageBox[];
  ydoc: Y.Doc;
  annotating: boolean;
  toolState: AnnotationToolState;
  zoom: number;
}>();

const emit = defineEmits<{
  size: [pageNumber: number, box: PageBox];
  'update:page': [page: number];
  'update:toolState': [state: AnnotationToolState];
}>();

const { t } = useI18n();

const scrollEl = ref<HTMLElement | null>(null);
const columnWidth = ref(0);
const viewHeight = ref(0);
const scrollTop = ref(0);

const widestPage = computed(() => Math.max(0, ...props.pageBoxes.map((b) => b.width)));
const scaleAt = (zoom: number) => pageScale(zoom, columnWidth.value, widestPage.value);
const scale = computed(() => scaleAt(props.zoom));
const slots = computed(() => layoutPages(props.pageBoxes, scale.value));
const columnHeight = computed(() => totalHeight(slots.value));
const contentWidth = computed(() =>
  Math.max(columnWidth.value, ...slots.value.map((s) => s.width))
);
const renderedPages = computed(
  () => new Set(pagesToRender(slots.value, scrollTop.value, viewHeight.value))
);
const page = computed(() => currentPage(slots.value, scrollTop.value, viewHeight.value));

watch(page, (p) => emit('update:page', p), { immediate: true });

function measure() {
  const el = scrollEl.value;
  if (!el) return;
  const style = getComputedStyle(el);
  const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  columnWidth.value = Math.max(0, el.clientWidth - (Number.isFinite(padding) ? padding : 0));
  viewHeight.value = el.clientHeight;
}

let frame = 0;
function onScroll() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    scrollTop.value = scrollEl.value?.scrollTop ?? 0;
  });
}

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  measure();
  if (scrollEl.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(scrollEl.value);
  }
});
onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  if (frame) cancelAnimationFrame(frame);
});

function scrollToOffset(top: number) {
  const el = scrollEl.value;
  if (!el) return;
  el.scrollTop = top;
  scrollTop.value = el.scrollTop;
}

function goToPage(pageNumber: number) {
  const slot = slots.value[pageNumber - 1];
  if (slot) scrollToOffset(slot.top);
}

// On zoom, keep the same place of the current page at the top of the window
watch(
  () => props.zoom,
  async (_zoom, oldZoom) => {
    const before = layoutPages(props.pageBoxes, scaleAt(oldZoom))[page.value - 1];
    const keepPage = page.value;
    const within = before && before.height > 0 ? (scrollTop.value - before.top) / before.height : 0;
    await nextTick();
    const after = slots.value[keepPage - 1];
    if (after) scrollToOffset(after.top + within * after.height);
  }
);

const pageRefs = new Map<number, InstanceType<typeof PdfPage>>();
function setPageRef(pageNumber: number, el: Element | ComponentPublicInstance | null) {
  if (el) pageRefs.set(pageNumber, el as InstanceType<typeof PdfPage>);
  else pageRefs.delete(pageNumber);
}

/** Download the current page with its annotations. False when it failed. */
async function exportPage(): Promise<boolean> {
  const target = pageRefs.get(page.value);
  const stem = (props.fileName || 'document').replace(/\.pdf$/i, '');
  return target ? target.exportPng(stem) : false;
}

defineExpose({ goToPage, exportPage });
</script>

<template>
  <div v-if="annotating" class="pdf-annotation-bar" contenteditable="false">
    <AnnotationToolbar
      :tool-state="toolState"
      @update:tool-state="emit('update:toolState', $event)"
    />
  </div>
  <div
    ref="scrollEl"
    class="pdf-scroll"
    contenteditable="false"
    tabindex="0"
    :aria-label="t('pdfBlock.ariaLabel', { name: fileName })"
    @scroll="onScroll"
  >
    <div class="pdf-column" :style="{ width: `${contentWidth}px`, height: `${columnHeight}px` }">
      <div
        v-for="slot in slots"
        :key="slot.pageNumber"
        class="pdf-slot"
        :style="{
          top: `${slot.top}px`,
          left: `${Math.max(0, (contentWidth - slot.width) / 2)}px`,
          width: `${slot.width}px`,
          height: `${slot.height}px`,
        }"
      >
        <PdfPage
          v-if="renderedPages.has(slot.pageNumber)"
          :ref="(el) => setPageRef(slot.pageNumber, el)"
          :doc="doc"
          :file-id="fileId"
          :page-number="slot.pageNumber"
          :scale="scale"
          :ydoc="ydoc"
          :annotating="annotating"
          :tool-state="toolState"
          @size="(n: number, box: PageBox) => emit('size', n, box)"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.pdf-annotation-bar {
  display: flex;
  justify-content: center;
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--color-border);
}

.pdf-scroll {
  position: relative;
  max-height: 70vh;
  min-height: 12rem;
  padding: var(--space-3);
  overflow: auto;
  /* Keep the width steady when the scrollbar appears, so pages do not re-render */
  scrollbar-gutter: stable;
  background: var(--color-surface-sunken);
}

.pdf-scroll:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: -2px;
}

.pdf-column {
  position: relative;
}

.pdf-slot {
  position: absolute;
  background: var(--color-surface);
  box-shadow: var(--shadow-sm);
}
</style>
