/**
 * PNG export of the Gantt view. The live view renders only the rows in sight,
 * so the export builds its own SVG of every row from the same model, then
 * draws it on a canvas.
 */
import type { GanttZoom } from '@librediary/shared';
import {
  DAY_WIDTH,
  HEADER_HEIGHT,
  LIST_WIDTH,
  ROW_HEIGHT,
  arrowPath,
  type GanttBar,
  type GanttListItem,
  type Tick,
} from './ganttModel';

export interface ExportColours {
  background: string;
  surface: string;
  text: string;
  textSecondary: string;
  border: string;
  accent: string;
  critical: string;
  arrow: string;
}

export interface GanttSvgInput {
  items: readonly GanttListItem[];
  range: { start: number; end: number };
  zoom: GanttZoom;
  ticks: { major: Tick[]; minor: Tick[] };
  critical: ReadonlySet<string>;
  colours: ExportColours;
  fontFamily: string;
  untitled: string;
}

const MAX_CANVAS_SIDE = 16_384;

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Drawing context shared by the row helpers below. */
interface Draw {
  input: GanttSvgInput;
  dayWidth: number;
  x: (day: number) => number;
  rowOf: ReadonlyMap<string, number>;
  parts: string[];
}

function drawHeader(d: Draw, width: number, height: number): void {
  const { ticks, colours: c } = d.input;
  const half = HEADER_HEIGHT / 2;
  d.parts.push(`<rect width="${width}" height="${height}" fill="${c.background}"/>`);
  for (const tick of ticks.minor) {
    const tx = d.x(tick.day);
    d.parts.push(
      `<line x1="${tx}" y1="${half}" x2="${tx}" y2="${height}" stroke="${c.border}" stroke-width="1"/>`,
      `<text x="${tx + 4}" y="${half + 16}" fill="${c.textSecondary}" font-size="11">${escapeXml(tick.label)}</text>`
    );
  }
  for (const tick of ticks.major) {
    d.parts.push(
      `<text x="${Math.max(d.x(tick.day), LIST_WIDTH) + 4}" y="16" fill="${c.text}" font-size="12" font-weight="600">${escapeXml(tick.label)}</text>`
    );
  }
  d.parts.push(
    `<line x1="0" y1="${HEADER_HEIGHT}" x2="${width}" y2="${HEADER_HEIGHT}" stroke="${c.border}"/>`,
    `<rect width="${LIST_WIDTH}" height="${height}" fill="${c.surface}"/>`,
    `<line x1="${LIST_WIDTH}" y1="0" x2="${LIST_WIDTH}" y2="${height}" stroke="${c.border}"/>`
  );
}

function drawBarShape(d: Draw, bar: GanttBar, mid: number): void {
  const c = d.input.colours;
  const colour = bar.colour ?? c.accent;
  const ring = d.input.critical.has(bar.id) ? ` stroke="${c.critical}" stroke-width="2"` : '';
  if (bar.milestone) {
    const cx = d.x(bar.start) + d.dayWidth / 2;
    d.parts.push(
      `<rect x="${cx - 6}" y="${mid - 6}" width="12" height="12" transform="rotate(45 ${cx} ${mid})" fill="${colour}"${ring}/>`
    );
    return;
  }
  const left = d.x(bar.start);
  const w = Math.max((bar.end - bar.start + 1) * d.dayWidth, 2);
  d.parts.push(
    `<rect x="${left}" y="${mid - 9}" width="${w}" height="18" rx="4" fill="${colour}" fill-opacity="0.35" stroke="${colour}"/>`
  );
  const progress = bar.progress ?? 0;
  if (progress > 0) {
    d.parts.push(
      `<rect x="${left}" y="${mid - 9}" width="${(w * progress) / 100}" height="18" rx="4" fill="${colour}"/>`
    );
  }
  if (ring) {
    d.parts.push(
      `<rect x="${left - 1}" y="${mid - 10}" width="${w + 2}" height="20" rx="5" fill="none"${ring}/>`
    );
  }
}

function drawArrows(d: Draw, bar: GanttBar, row: number): void {
  const { items, critical, colours: c } = d.input;
  for (const dep of bar.deps) {
    const from = d.rowOf.get(dep);
    const pred = from === undefined ? undefined : items[from];
    if (from === undefined || pred?.kind !== 'task' || !pred.bar) continue;
    const path = arrowPath(
      from,
      d.x(pred.bar.end + 1) - LIST_WIDTH,
      row,
      d.x(bar.start) - LIST_WIDTH
    );
    const stroke = critical.has(bar.id) && critical.has(dep) ? c.critical : c.arrow;
    d.parts.push(
      `<path d="${path}" transform="translate(${LIST_WIDTH} ${HEADER_HEIGHT})" fill="none" stroke="${stroke}" stroke-width="1.25"/>`
    );
  }
}

function drawRow(d: Draw, item: GanttListItem, row: number): void {
  const c = d.input.colours;
  const mid = HEADER_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
  if (item.kind === 'group') {
    d.parts.push(
      `<text x="12" y="${mid + 4}" fill="${c.text}" font-size="12" font-weight="600">${escapeXml(clip(`${item.label} (${item.count})`, 32))}</text>`
    );
    return;
  }
  const title = item.title || d.input.untitled;
  d.parts.push(
    `<text x="12" y="${mid + 4}" fill="${c.text}" font-size="12">${escapeXml(clip(title, 32))}</text>`
  );
  if (!item.bar) return;
  drawBarShape(d, item.bar, mid);
  d.parts.push(
    `<text x="${d.x(item.bar.end + 1) + 6}" y="${mid + 4}" fill="${c.textSecondary}" font-size="11">${escapeXml(clip(title, 40))}</text>`
  );
  drawArrows(d, item.bar, row);
}

export function buildGanttSvg(input: GanttSvgInput): {
  svg: string;
  width: number;
  height: number;
} {
  const { items, range, zoom } = input;
  const dayWidth = DAY_WIDTH[zoom];
  const width = LIST_WIDTH + (range.end - range.start + 1) * dayWidth;
  const height = HEADER_HEIGHT + items.length * ROW_HEIGHT;
  const rowOf = new Map<string, number>();
  items.forEach((item, i) => {
    if (item.kind === 'task') rowOf.set(item.id, i);
  });
  const d: Draw = {
    input,
    dayWidth,
    x: (day) => LIST_WIDTH + (day - range.start) * dayWidth,
    rowOf,
    parts: [],
  };
  drawHeader(d, width, height);
  items.forEach((item, i) => drawRow(d, item, i));
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${escapeXml(input.fontFamily)}">` +
    d.parts.join('') +
    '</svg>';
  return { svg, width, height };
}

/** The canvas scale for an export: sharp on high-density screens, inside the canvas size limit. */
function exportScale(width: number, height: number, pixelRatio: number): number {
  return Math.min(Math.max(pixelRatio, 1), 2, MAX_CANVAS_SIDE / width, MAX_CANVAS_SIDE / height);
}

/** Draw the SVG on a canvas and download it as a PNG file. */
export async function downloadGanttPng(
  svg: { svg: string; width: number; height: number },
  fileName: string
): Promise<void> {
  const scale = exportScale(svg.width, svg.height, window.devicePixelRatio || 1);
  const url = URL.createObjectURL(new Blob([svg.svg], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.decoding = 'async';
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('The Gantt image could not be drawn'));
    });
    image.src = url;
    await loaded;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(svg.width * scale);
    canvas.height = Math.round(svg.height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is not available');
    context.scale(scale, scale);
    context.drawImage(image, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png')
    );
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(link.href);
  } finally {
    URL.revokeObjectURL(url);
  }
}
