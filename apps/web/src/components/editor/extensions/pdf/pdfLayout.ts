/**
 * Pure layout maths for the PDF viewer: page positions in the scroll column,
 * the pages to render for a scroll position, and zoom steps. No DOM here, so
 * it is easy to test and the virtualisation does not depend on observers.
 */

export interface PageBox {
  /** Width and height in PDF points at scale 1. */
  width: number;
  height: number;
}

export interface PageSlot {
  pageNumber: number;
  top: number;
  width: number;
  height: number;
}

/** Vertical space between pages, in CSS pixels. */
export const PAGE_GAP = 12;

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const;

/** Pages drawn above and below the visible ones, so scrolling does not show blanks. */
const OVERSCAN_PAGES = 1;

/**
 * CSS pixels per PDF point. Zoom 1 fits the widest page to the column width.
 */
export function pageScale(zoom: number, columnWidth: number, widestPage: number): number {
  if (!(columnWidth > 0) || !(widestPage > 0)) return 0;
  return clampZoom(zoom) * (columnWidth / widestPage);
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function nextZoom(zoom: number, direction: 1 | -1): number {
  const z = clampZoom(zoom);
  const steps = direction === 1 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  const found = steps.find((s) => (direction === 1 ? s > z + 1e-9 : s < z - 1e-9));
  return found ?? z;
}

/** Stack the pages top to bottom at `scale`. */
export function layoutPages(boxes: readonly PageBox[], scale: number): PageSlot[] {
  const slots: PageSlot[] = [];
  let top = 0;
  boxes.forEach((box, i) => {
    const width = box.width * scale;
    const height = box.height * scale;
    slots.push({ pageNumber: i + 1, top, width, height });
    top += height + PAGE_GAP;
  });
  return slots;
}

export function totalHeight(slots: readonly PageSlot[]): number {
  const last = slots[slots.length - 1];
  return last ? last.top + last.height : 0;
}

/** Index of the first slot whose bottom edge is below `y` (binary search). */
function firstSlotBelow(slots: readonly PageSlot[], y: number): number {
  let lo = 0;
  let hi = slots.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const slot = slots[mid]!;
    if (slot.top + slot.height < y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Page numbers to render for a scroll window [scrollTop, scrollTop + viewHeight],
 * plus `overscan` pages on each side. Empty when there is nothing to show.
 */
export function pagesToRender(
  slots: readonly PageSlot[],
  scrollTop: number,
  viewHeight: number,
  overscan = OVERSCAN_PAGES
): number[] {
  if (slots.length === 0 || !(viewHeight > 0)) return [];
  const first = firstSlotBelow(slots, scrollTop);
  let last = first;
  const bottom = scrollTop + viewHeight;
  while (last + 1 < slots.length && slots[last + 1]!.top < bottom) last += 1;
  const from = Math.max(0, first - overscan);
  const to = Math.min(slots.length - 1, last + overscan);
  const pages: number[] = [];
  for (let i = from; i <= to; i += 1) pages.push(i + 1);
  return pages;
}

/** The page shown at the top part of the window: the one that holds its upper third. */
export function currentPage(
  slots: readonly PageSlot[],
  scrollTop: number,
  viewHeight: number
): number {
  if (slots.length === 0) return 1;
  return slots[firstSlotBelow(slots, scrollTop + viewHeight / 3)]!.pageNumber;
}

/** Parse a page number the user typed. Null when it is not a page of the document. */
export function parsePageInput(value: string, pageCount: number): number | null {
  if (!/^\s*\d+\s*$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= pageCount ? n : null;
}
