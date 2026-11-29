import { computed, ref } from 'vue';
import type { Ref } from 'vue';
import type * as Y from 'yjs';
import { pdfHighlightSchema } from '@librediary/shared';
import type { PdfHighlight, PdfHighlightColour } from '@librediary/shared';
import { useTargetedYMap } from '@/composables/useTargetedYMap';
import type { PageRect } from './PdfTextLayer.vue';
import { newEntryId, pdfPageTarget } from './pdfEntries';
import { rangeMatches } from './pdfText';

/** What this composable needs from the page's text layer. */
export interface TextLayerApi {
  offsetsFor(range: Range): { start: number; end: number; text: string } | null;
  rectsFor(start: number, end: number): PageRect[];
  getText(): string;
}

interface HighlightBox {
  highlight: PdfHighlight;
  rects: PageRect[];
}

function contains(rect: PageRect, x: number, y: number): boolean {
  return (
    x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height
  );
}

/**
 * Text highlights of one PDF page, synced through the flat Yjs map
 * `pdfHighlights`, and the screen boxes they cover once the text is laid out.
 */
export function usePdfHighlights(options: {
  ydoc: Y.Doc;
  fileId: string;
  pageNumber: number;
  textLayer: Ref<TextLayerApi | null>;
  author: () => string;
}) {
  const { items, set, update, remove } = useTargetedYMap<PdfHighlight>({
    ydoc: options.ydoc,
    mapName: 'pdfHighlights',
    targetKey: pdfPageTarget(options.fileId, options.pageNumber),
    schema: pdfHighlightSchema,
  });

  /** Goes up each time the text layer finishes, so the boxes are measured again. */
  const textVersion = ref(0);
  const openId = ref<string | null>(null);

  const boxes = computed<HighlightBox[]>(() => {
    void textVersion.value;
    const layer = options.textLayer.value;
    if (!layer || textVersion.value === 0) return [];
    const text = layer.getText();
    return items.value.flatMap((highlight) => {
      if (!rangeMatches(text, highlight.start, highlight.end, highlight.text)) {
        console.warn(`[pdf-block] highlight ${highlight.id} no longer fits the page text`);
        return [];
      }
      return [{ highlight, rects: layer.rectsFor(highlight.start, highlight.end) }];
    });
  });

  const openBox = computed(() => boxes.value.find((b) => b.highlight.id === openId.value) ?? null);

  /** Highlight this page's part of a selection. False when the range misses this page. */
  function addFromRange(range: Range, colour: PdfHighlightColour): boolean {
    const part = options.textLayer.value?.offsetsFor(range);
    if (!part) return false;
    set({
      id: newEntryId('hl'),
      ...part,
      colour,
      note: '',
      createdBy: options.author(),
      createdAt: new Date().toISOString(),
    });
    return true;
  }

  /** Open the highlight under a point (page fractions), or close the open one. */
  function openAt(x: number, y: number) {
    const hit = boxes.value.findLast((b) => b.rects.some((r) => contains(r, x, y)));
    openId.value = hit?.highlight.id ?? null;
  }

  function removeHighlight(id: string) {
    remove(id);
    if (openId.value === id) openId.value = null;
  }

  return {
    highlights: items,
    boxes,
    openId,
    openBox,
    textReady: () => textVersion.value++,
    addFromRange,
    openAt,
    updateHighlight: update,
    removeHighlight,
  };
}
