<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { renderTextLayer } from './pdfLoader';
import type { PDFPageProxy } from './pdfLoader';
import { itemStarts, pageText, rangePieces, toPageOffset } from './pdfText';

/**
 * The selectable text of one PDF page, from the PDF.js text layer. It lies
 * over the canvas; its spans are transparent, so only the selection shows.
 */
const props = defineProps<{
  page: PDFPageProxy;
  /** CSS pixels per PDF point. */
  scale: number;
}>();

const emit = defineEmits<{
  ready: [];
  /** A click with no text selected, at fractions (0-1) of the page size. */
  point: [x: number, y: number];
}>();

/** A rectangle in fractions (0-1) of the page width and height. */
export interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const container = ref<HTMLElement | null>(null);
let divs: HTMLElement[] = [];
let items: string[] = [];
let starts: number[] = [0];
let text = '';
let controller: AbortController | null = null;

async function render() {
  controller?.abort();
  const el = container.value;
  if (!el) return;
  const myController = new AbortController();
  controller = myController;
  el.replaceChildren();
  divs = [];
  items = [];
  starts = [0];
  text = '';
  try {
    const rendered = await renderTextLayer(props.page, el, myController.signal);
    if (!rendered) return;
    divs = rendered.divs;
    items = rendered.items;
    if (divs.length !== items.length) {
      throw new Error(`text layer has ${divs.length} spans for ${items.length} items`);
    }
    starts = itemStarts(items);
    text = pageText(items);
    emit('ready');
  } catch (error) {
    if (!myController.signal.aborted) console.error('[pdf-block] text layer failed:', error);
  }
}

watch([container, () => props.page], render);
onBeforeUnmount(() => controller?.abort());

/** Offset of a DOM boundary point that lies in span `index`, else null. */
function pointIn(index: number, node: Node, offset: number): number | null {
  const div = divs[index]!;
  if (!div.contains(node)) return null;
  // The span holds one text node; a point on the span itself is before or after it
  const local = node === div ? (offset === 0 ? 0 : items[index]!.length) : offset;
  return toPageOffset(starts, index, Math.min(local, items[index]!.length));
}

/** Indexes of the non-empty spans a range touches, in order. */
function touchedSpans(range: Range): number[] {
  return divs.flatMap((div, index) => (items[index] && range.intersectsNode(div) ? [index] : []));
}

/**
 * The part of a DOM selection range that lies on this page, as page offsets.
 * Null when the range does not touch this page's text.
 */
function offsetsFor(range: Range): { start: number; end: number; text: string } | null {
  const touched = touchedSpans(range);
  const first = touched[0];
  const last = touched[touched.length - 1];
  if (first === undefined || last === undefined) return null;
  // A range that starts or ends outside the span covers it from its start or to its end
  const start = pointIn(first, range.startContainer, range.startOffset) ?? starts[first]!;
  const end = pointIn(last, range.endContainer, range.endOffset) ?? starts[last + 1]!;
  return end > start ? { start, end, text: text.slice(start, end) } : null;
}

/** Screen rectangles of the page range [start, end), in page fractions. */
function rectsFor(start: number, end: number): PageRect[] {
  const el = container.value;
  if (!el) return [];
  const box = el.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0)) return [];
  const rects: PageRect[] = [];
  for (const piece of rangePieces(starts, start, end)) {
    const node = divs[piece.index]?.firstChild;
    if (!node) continue;
    const range = document.createRange();
    range.setStart(node, piece.from);
    range.setEnd(node, piece.to);
    for (const r of Array.from(range.getClientRects())) {
      rects.push({
        left: (r.left - box.left) / box.width,
        top: (r.top - box.top) / box.height,
        width: r.width / box.width,
        height: r.height / box.height,
      });
    }
  }
  return rects;
}

function onClick(event: MouseEvent) {
  const el = container.value;
  if (!el || !window.getSelection()?.isCollapsed) return;
  const box = el.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0)) return;
  emit('point', (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
}

defineExpose({ offsetsFor, rectsFor, getText: () => text });
</script>

<template>
  <div
    ref="container"
    class="textLayer pdf-text-layer"
    :style="{ '--total-scale-factor': scale, '--scale-round-x': '1px', '--scale-round-y': '1px' }"
    @click="onClick"
  />
</template>

<style>
/*
 * The PDF.js text layer, from pdfjs-dist/web/pdf_viewer.css (Apache-2.0),
 * cut down to what a text layer needs. Unscoped: PDF.js makes the spans.
 */
.pdf-text-layer {
  position: absolute;
  inset: 0;
  overflow: clip;
  line-height: 1;
  text-align: initial;
  letter-spacing: normal;
  word-spacing: normal;
  text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  caret-color: CanvasText;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
}

.pdf-text-layer :is(span, br) {
  position: absolute;
  color: transparent;
  white-space: pre;
  cursor: text;
  transform-origin: 0% 0%;
  user-select: text;
}

.pdf-text-layer > :not(.markedContent),
.pdf-text-layer .markedContent span:not(.markedContent) {
  z-index: 1;
  --font-height: 0;
  font-size: calc(var(--text-scale-factor) * var(--font-height));
  --scale-x: 1;
  --rotate: 0deg;
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}

.pdf-text-layer .markedContent {
  display: contents;
}

.pdf-text-layer span[role='img'] {
  cursor: default;
  user-select: none;
}

.pdf-text-layer ::selection {
  color: transparent;
  background: var(--color-selection);
}

.pdf-text-layer br::selection {
  background: transparent;
}

.pdf-text-layer .endOfContent {
  position: absolute;
  inset: 100% 0 0;
  z-index: 0;
  display: block;
  cursor: default;
  user-select: none;
}
</style>
