<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ComponentPublicInstance } from 'vue';
import { useI18n } from 'vue-i18n';
import type * as Y from 'yjs';
import type { AnnotationToolState } from '@/components/annotations/types';
import AnnotationToolbar from '@/components/annotations/AnnotationToolbar.vue';
import type { PdfHighlightColour } from '@librediary/shared';
import PdfPage from './PdfPage.vue';
import PdfColourSwatches from './PdfColourSwatches.vue';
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
  editable: boolean;
  placingNote: boolean;
  author: string;
  /** Comments per page number; null hides the page comment badges. */
  commentCounts: ReadonlyMap<number, number> | null;
}>();

const emit = defineEmits<{
  size: [pageNumber: number, box: PageBox];
  'update:page': [page: number];
  'update:toolState': [state: AnnotationToolState];
  notePlaced: [];
  openComments: [page: number];
}>();

const { t } = useI18n();

const rootEl = ref<HTMLElement | null>(null);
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
  chooser.value = null;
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

/**
 * The block is draggable as a whole, and a draggable ancestor turns a text
 * drag into a block drag. While the mouse is down in the pages, the block is
 * not draggable; the press also stays out of the editor.
 */
function holdBlockDrag(event: MouseEvent) {
  event.stopPropagation();
  const block = (event.currentTarget as HTMLElement).closest<HTMLElement>('[draggable="true"]');
  if (!block) return;
  block.draggable = false;
  document.addEventListener('mouseup', () => (block.draggable = true), { once: true });
}

// ---- Text highlights ----

/** Where the colour chooser for the current text selection shows, in block pixels. */
const chooser = ref<{ left: number; top: number } | null>(null);
let selectedRange: Range | null = null;

/** The selection when it lies in this viewer's pages, else null. */
function viewerSelection(): Range | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return scrollEl.value?.contains(range.commonAncestorContainer) ? range : null;
}

function onSelectionEnd() {
  const range = props.editable && !props.annotating ? viewerSelection() : null;
  const root = rootEl.value;
  if (!range || !root) {
    chooser.value = null;
    selectedRange = null;
    return;
  }
  selectedRange = range.cloneRange();
  const rect = range.getBoundingClientRect();
  const box = root.getBoundingClientRect();
  chooser.value = {
    left: Math.max(0, Math.min(rect.left - box.left, box.width - 180)),
    top: rect.bottom - box.top + 6,
  };
}

/** Highlight the selection on every page it covers: one highlight per page. */
function highlightSelection(colour: PdfHighlightColour) {
  const range = selectedRange;
  chooser.value = null;
  selectedRange = null;
  if (!range) return;
  for (const page of pageRefs.values()) page.highlightRange(range, colour);
  window.getSelection()?.removeAllRanges();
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
  <div ref="rootEl" class="pdf-viewer">
    <div
      ref="scrollEl"
      class="pdf-scroll"
      contenteditable="false"
      tabindex="0"
      :aria-label="t('pdfBlock.ariaLabel', { name: fileName })"
      @scroll="onScroll"
      @mousedown="holdBlockDrag"
      @mouseup="onSelectionEnd"
      @keyup.shift="onSelectionEnd"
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
            :editable="editable"
            :placing-note="placingNote"
            :author="author"
            @size="(n: number, box: PageBox) => emit('size', n, box)"
            @note-placed="emit('notePlaced')"
          />
          <button
            v-if="commentCounts?.get(slot.pageNumber)"
            type="button"
            class="pdf-comment-badge"
            :data-page-comments="slot.pageNumber"
            :aria-label="
              t('pdfBlock.pageComments', {
                count: commentCounts.get(slot.pageNumber),
                page: slot.pageNumber,
              })
            "
            @click="emit('openComments', slot.pageNumber)"
          >
            <svg width="14" height="14" viewBox="0 0 18 18" fill="none" aria-hidden="true">
              <path
                d="M15.75 9C15.75 12.7279 12.7279 15.75 9 15.75C7.83594 15.75 6.74219 15.4688 5.78125 14.9609L2.25 15.75L3.03906 12.2188C2.53125 11.2578 2.25 10.1641 2.25 9C2.25 5.27208 5.27208 2.25 9 2.25C12.7279 2.25 15.75 5.27208 15.75 9Z"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linejoin="round"
              />
            </svg>
            {{ commentCounts.get(slot.pageNumber) }}
          </button>
        </div>
      </div>
    </div>
    <div
      v-if="chooser"
      class="pdf-chooser"
      contenteditable="false"
      data-testid="pdf-highlight-chooser"
      :style="{ left: `${chooser.left}px`, top: `${chooser.top}px` }"
      @mousedown.stop
    >
      <PdfColourSwatches @pick="highlightSelection" />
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

.pdf-viewer {
  position: relative;
}

.pdf-chooser {
  position: absolute;
  z-index: 13;
  padding: var(--space-1);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
}

.pdf-comment-badge {
  position: absolute;
  top: var(--space-1);
  left: var(--space-1);
  z-index: 11;
  display: inline-flex;
  gap: 2px;
  align-items: center;
  min-height: 24px;
  padding: 0 var(--space-1);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-inverse);
  background: var(--color-accent-active);
  border: 0;
  border-radius: var(--radius-full);
  cursor: pointer;
}

.pdf-comment-badge:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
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
