<script setup lang="ts">
/**
 * Gantt view: one bar per row from a start date to an end date (or a
 * duration), finish-to-start dependency arrows from a self-relation, the
 * critical path, drag and keyboard editing with push-only cascade, and PNG
 * export. Rows are virtualised, so only the rows in sight are in the DOM.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DayRange, GanttTask, GanttZoom } from '@librediary/shared';
import {
  cascadeSchedule,
  criticalPath,
  findCycle,
  formatDay,
  localToday,
} from '@librediary/shared';
import { useDatabasesStore, useOrganizationsStore } from '@/stores';
import { useToast } from '@/composables';
import GanttDependencyPicker from './gantt/GanttDependencyPicker.vue';
import GanttArrows from './gantt/GanttArrows.vue';
import GanttSettings from './gantt/GanttSettings.vue';
import GanttTimeHeader from './gantt/GanttTimeHeader.vue';
import GanttToolbar from './gantt/GanttToolbar.vue';
import GanttTaskRow from './gantt/GanttTaskRow.vue';
import {
  DAY_WIDTH,
  HEADER_HEIGHT,
  LIST_WIDTH,
  ROW_HEIGHT,
  applyDrag,
  arrowPath,
  buildBars,
  buildListItems,
  cellsForRange,
  configKeyOf,
  dependencyIds,
  dragDays,
  keyMove,
  headerTicks,
  propertiesForSlot,
  resolveGanttConfig,
  timelineRange,
  visibleRange,
  type DragMode,
  type GanttBar,
  type GanttSlot,
  type GroupLabel,
} from './gantt/ganttModel';
import { buildGanttSvg, downloadGanttPng } from './gantt/ganttExport';

const databasesStore = useDatabasesStore();
const organizationsStore = useOrganizationsStore();
const toast = useToast();
const { t, locale } = useI18n();

// ===========================================
// CONFIG
// ===========================================

const databaseId = computed(() => databasesStore.currentDatabaseId ?? '');
const config = computed(() =>
  resolveGanttConfig(databasesStore.activeView?.config, databasesStore.properties, databaseId.value)
);
const titleProperty = computed(() => databasesStore.sortedProperties[0] ?? null);
const zoom = computed<GanttZoom>(() => config.value.zoom);
const dayWidth = computed(() => DAY_WIDTH[zoom.value]);

const SLOTS: GanttSlot[] = [
  'start',
  'end',
  'duration',
  'dependency',
  'progress',
  'colour',
  'group',
];
const slotOptions = computed(
  () =>
    Object.fromEntries(
      SLOTS.map((slot) => [
        slot,
        propertiesForSlot(slot, databasesStore.properties, databaseId.value),
      ])
    ) as Record<GanttSlot, ReturnType<typeof propertiesForSlot>>
);

async function saveConfig(patch: Record<string, unknown>) {
  const view = databasesStore.activeView;
  if (!view) return;
  const next: Record<string, unknown> = { ...((view.config as Record<string, unknown>) ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === '') delete next[key];
    else next[key] = value;
  }
  await databasesStore.updateView(view.id, { config: next });
}

function setSlot(slot: GanttSlot, propertyId: string) {
  const patch: Record<string, unknown> = { [configKeyOf(slot)]: propertyId };
  // An end date and a duration are two ways to say one thing: keep one
  if (slot === 'end' && propertyId) patch[configKeyOf('duration')] = undefined;
  if (slot === 'duration' && propertyId) patch[configKeyOf('end')] = undefined;
  void saveConfig(patch);
}

function setZoom(next: GanttZoom) {
  void saveConfig({ zoom: next });
}

// ===========================================
// MODEL
// ===========================================

/** Every row: cascade, cycles and the critical path ignore the view's filters. */
const allBuilt = computed(() => buildBars(databasesStore.rows, config.value, titleProperty.value));
const barById = computed(() => new Map(allBuilt.value.bars.map((b) => [b.id, b])));

const dependencyNodes = computed(() =>
  databasesStore.rows.map((row) => ({
    id: row.id,
    deps: dependencyIds(row, config.value.dependency),
  }))
);
const titles = computed(() => {
  const map = new Map<string, string>();
  for (const bar of allBuilt.value.bars) map.set(bar.id, bar.title);
  for (const plain of allBuilt.value.undated) map.set(plain.id, plain.title);
  return map;
});

const cycle = computed(() => (config.value.dependency ? findCycle(dependencyNodes.value) : null));
const cycleText = computed(() =>
  cycle.value
    ? cycle.value.map((id) => titles.value.get(id) || t('databases.gantt.untitled')).join(' → ')
    : ''
);

const tasks = computed<GanttTask[]>(() =>
  allBuilt.value.bars.map((b) => ({ id: b.id, start: b.start, end: b.end, deps: b.deps }))
);

const critical = computed<ReadonlySet<string>>(() => {
  if (!config.value.showCriticalPath || !config.value.dependency || cycle.value) return new Set();
  const result = criticalPath(tasks.value);
  return result.ok ? result.value : new Set();
});

const groups = computed<GroupLabel[] | null>(() => {
  const group = config.value.group;
  if (!group) return null;
  if (group.type === 'SELECT') {
    const options = (group.config as { options?: Array<{ label: string }> } | null)?.options ?? [];
    return options.map((o) => ({ key: o.label, label: o.label }));
  }
  const ids = new Set<string>();
  for (const row of databasesStore.rows) {
    const value = (row.cells as Record<string, unknown>)[group.id];
    if (typeof value === 'string' && value) ids.add(value);
  }
  return [...ids]
    .map((id) => ({
      key: id,
      label: organizationsStore.members.find((m) => m.user.id === id)?.user.name ?? id,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
});

const items = computed(() =>
  buildListItems(
    databasesStore.filteredAndSortedRows.map((r) => r.id),
    allBuilt.value.bars,
    allBuilt.value.undated,
    groups.value,
    t('databases.gantt.noValue')
  )
);
const rowIndex = computed(() => {
  const map = new Map<string, number>();
  items.value.forEach((item, i) => {
    if (item.kind === 'task') map.set(item.id, i);
  });
  return map;
});
const hasDatedRows = computed(() => allBuilt.value.bars.length > 0);

// ===========================================
// PREVIEW (drag and cascade before the save)
// ===========================================

const preview = ref<ReadonlyMap<string, DayRange> | null>(null);
const saving = ref(false);

function shown(bar: GanttBar): DayRange {
  return preview.value?.get(bar.id) ?? bar;
}

/** The moved task and every dependent it pushes, or only the task while a loop exists. */
function planMove(bar: GanttBar, range: DayRange): Map<string, DayRange> {
  if (cycle.value || !config.value.dependency) return new Map([[bar.id, range]]);
  const result = cascadeSchedule(tasks.value, bar.id, range);
  if (!result.ok) return new Map([[bar.id, range]]);
  // The moved task is left out when its range did not change; the preview still needs it
  return new Map([[bar.id, range], ...result.value]);
}

/** Saves in flight at once: the API rate limit is per client, so a long cascade is paced. */
const SAVE_CONCURRENCY = 4;

/**
 * Save the changed rows in dependency order (the order of `changes`). After
 * the first failure no new save starts, so the saved rows are a prefix of the
 * chain, and the rows are loaded again to show what the server holds.
 */
async function commit(changes: ReadonlyMap<string, DayRange>): Promise<boolean> {
  const pending: Array<{ id: string; cells: Record<string, unknown> }> = [];
  for (const [id, range] of changes) {
    const before = barById.value.get(id);
    if (!before) throw new Error(`Gantt commit: no bar for row ${id}`);
    if (before.start === range.start && before.end === range.end) continue;
    pending.push({ id, cells: cellsForRange(config.value, before, range) });
  }
  if (pending.length === 0) return true;
  saving.value = true;
  try {
    let next = 0;
    let saved = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < pending.length) {
        const write = pending[next++]!;
        try {
          await databasesStore.updateRow(write.id, { cells: write.cells });
          saved++;
        } catch {
          failed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, pending.length) }, worker));
    if (failed) {
      toast.error(t('databases.gantt.saveFailed', { count: pending.length - saved }));
      if (databaseId.value) await databasesStore.reloadRows(databaseId.value);
      return false;
    }
    return true;
  } finally {
    saving.value = false;
  }
}

// ===========================================
// SCROLL AND VIRTUALISATION
// ===========================================

const scrollRef = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const scrollLeft = ref(0);
const viewportHeight = ref(600);
const viewportWidth = ref(1000);
let frame = 0;
let resizeObserver: ResizeObserver | null = null;

function onScroll() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const el = scrollRef.value;
    if (!el) return;
    scrollTop.value = el.scrollTop;
    scrollLeft.value = el.scrollLeft;
  });
}

const todayDay = localToday();
/** The range at drag start: a bar dragged past the edge must not shift the canvas under the pointer. */
const frozenRange = ref<DayRange | null>(null);
const range = computed(
  () => frozenRange.value ?? timelineRange(allBuilt.value.bars.map(shown), todayDay, zoom.value)
);
const timelineWidth = computed(() => (range.value.end - range.value.start + 1) * dayWidth.value);
const bodyHeight = computed(() => items.value.length * ROW_HEIGHT);
const xOf = (day: number): number => (day - range.value.start) * dayWidth.value;

const rows = computed(() =>
  visibleRange(
    scrollTop.value,
    Math.max(0, viewportHeight.value - HEADER_HEIGHT),
    items.value.length
  )
);
/** The bar of a row that raised a bar event: a row without a bar renders no bar, so none can fire. */
function barOf(row: { key: string; bar: GanttBar | null }): GanttBar {
  if (!row.bar) throw new Error(`Gantt: bar event from row ${row.key}, which has no bar`);
  return row.bar;
}

/** What each rendered row shows, worked out here so the template only binds values. */
const visibleRows = computed(() =>
  items.value.slice(rows.value.first, rows.value.last).map((item, k) => {
    const index = rows.value.first + k;
    const bar = item.kind === 'task' ? item.bar : null;
    return {
      key: item.kind === 'group' ? `group:${item.key}` : item.id,
      item,
      index,
      bar,
      style: {
        top: `${HEADER_HEIGHT + index * ROW_HEIGHT}px`,
        width: `${LIST_WIDTH + timelineWidth.value}px`,
      },
      barStyle: bar ? barStyle(bar) : undefined,
      labelStyle: bar ? labelStyle(bar) : undefined,
      barLabel: bar ? barLabel(bar) : '',
      critical: bar !== null && critical.value.has(bar.id),
      moving: bar !== null && (preview.value?.has(bar.id) ?? false),
    };
  })
);

const dayWindow = computed(() => {
  const from = range.value.start + Math.floor(scrollLeft.value / dayWidth.value) - 2;
  const span = Math.ceil(viewportWidth.value / dayWidth.value) + 4;
  return {
    from: Math.max(range.value.start, from),
    to: Math.min(range.value.end, from + span),
  };
});
const quarterLabel = (q: number): string => t('databases.gantt.quarter', { n: q });
const ticks = computed(() =>
  headerTicks(zoom.value, dayWindow.value.from, dayWindow.value.to, locale.value, quarterLabel)
);

interface Arrow {
  key: string;
  d: string;
  critical: boolean;
}

/** Arrows with at least one end in the rendered rows. */
const arrows = computed<Arrow[]>(() => {
  if (!config.value.dependency) return [];
  const out: Arrow[] = [];
  const { first, last } = rows.value;
  const inView = (i: number) => i >= first && i < last;
  items.value.forEach((item, i) => {
    if (item.kind !== 'task' || !item.bar) return;
    for (const dep of item.bar.deps) {
      const from = rowIndex.value.get(dep);
      const pred = barById.value.get(dep);
      if (from === undefined || !pred || (!inView(i) && !inView(from))) continue;
      const a = shown(pred);
      const b = shown(item.bar);
      out.push({
        key: `${dep}>${item.id}`,
        d: arrowPath(from, xOf(a.end + 1), i, xOf(b.start)),
        critical: critical.value.has(dep) && critical.value.has(item.id),
      });
    }
  });
  return out;
});

function scrollToDay(day: number) {
  const el = scrollRef.value;
  if (!el) return;
  el.scrollLeft = Math.max(0, xOf(day) - (el.clientWidth - LIST_WIDTH) / 3);
}

onMounted(async () => {
  await nextTick();
  const el = scrollRef.value;
  if (!el) return;
  viewportHeight.value = el.clientHeight || viewportHeight.value;
  viewportWidth.value = el.clientWidth || viewportWidth.value;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      viewportHeight.value = el.clientHeight || viewportHeight.value;
      viewportWidth.value = el.clientWidth || viewportWidth.value;
    });
    resizeObserver.observe(el);
  }
  scrollToDay(todayDay);
});

watch(zoom, async () => {
  await nextTick();
  scrollToDay(todayDay);
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  if (frame) cancelAnimationFrame(frame);
  endDrag();
});

// ===========================================
// DRAG
// ===========================================

interface DragState {
  bar: GanttBar;
  mode: DragMode;
  originX: number;
  days: number;
  pointerId: number;
  target: HTMLElement;
}
let drag: DragState | null = null;

function onBarPointerDown(event: PointerEvent, bar: GanttBar, mode: DragMode) {
  if (event.button !== 0 || saving.value) return;
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget as HTMLElement;
  target.setPointerCapture(event.pointerId);
  drag = { bar, mode, originX: event.clientX, days: 0, pointerId: event.pointerId, target };
  frozenRange.value = range.value;
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);
}

function onPointerMove(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const days = dragDays(event.clientX - drag.originX, zoom.value);
  if (days === drag.days) return;
  drag.days = days;
  preview.value = days === 0 ? null : planMove(drag.bar, applyDrag(drag.bar, drag.mode, days));
}

async function onPointerUp(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const changes = preview.value;
  endDrag();
  if (!changes) return;
  await commit(changes);
  preview.value = null;
}

function onPointerCancel() {
  endDrag();
  preview.value = null;
}

function endDrag() {
  frozenRange.value = null;
  if (drag?.target.hasPointerCapture(drag.pointerId)) {
    drag.target.releasePointerCapture(drag.pointerId);
  }
  drag = null;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerCancel);
}

// ===========================================
// KEYBOARD
// ===========================================

const announcement = ref('');
const dateFormat = computed(
  () => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeZone: 'UTC' })
);
const fmt = (day: number): string => dateFormat.value.format(new Date(day * 86_400_000));

function barLabel(bar: GanttBar): string {
  const r = shown(bar);
  const title = bar.title || t('databases.gantt.untitled');
  const base = bar.milestone
    ? t('databases.gantt.milestoneLabel', { task: title, date: fmt(r.start) })
    : t('databases.gantt.barLabel', { task: title, start: fmt(r.start), end: fmt(r.end) });
  return critical.value.has(bar.id) ? `${base}. ${t('databases.gantt.onCriticalPath')}` : base;
}

function announceMove(next: DayRange, pushed: number) {
  const moved = t('databases.gantt.movedTo', { start: fmt(next.start), end: fmt(next.end) });
  announcement.value =
    pushed > 0 ? `${moved} ${t('databases.gantt.pushedTasks', { count: pushed })}` : moved;
}

async function onBarKeydown(event: KeyboardEvent, bar: GanttBar) {
  const move = keyMove(event);
  if (!move) return;
  event.preventDefault();
  if (saving.value) return;
  const next = applyDrag(bar, move.mode, move.days);
  if (next.start === bar.start && next.end === bar.end) return;
  const changes = planMove(bar, next);
  preview.value = changes;
  const saved = await commit(changes);
  preview.value = null;
  if (saved) announceMove(next, changes.size - 1);
}

// ===========================================
// DEPENDENCY PICKER
// ===========================================

const pickerFor = ref<{ id: string; top: number } | null>(null);
const pickerSelected = computed(() => {
  const id = pickerFor.value?.id;
  const row = id ? databasesStore.rows.find((r) => r.id === id) : undefined;
  return row ? dependencyIds(row, config.value.dependency) : [];
});

function openPicker(id: string, index: number) {
  pickerFor.value = { id, top: HEADER_HEIGHT + (index + 1) * ROW_HEIGHT };
}

async function saveDependencies(ids: string[]) {
  const target = pickerFor.value;
  const dependency = config.value.dependency;
  pickerFor.value = null;
  if (!target || !dependency) return;
  try {
    await databasesStore.updateRowCell(target.id, dependency.id, ids);
  } catch {
    toast.error(t('databases.gantt.saveFailed', { count: 1 }));
  }
}

// ===========================================
// EXPORT
// ===========================================

const rootRef = ref<HTMLElement | null>(null);
const exporting = ref(false);

async function exportPng() {
  const root = rootRef.value;
  if (!root || exporting.value) return;
  exporting.value = true;
  try {
    const css = getComputedStyle(root);
    const token = (name: string) => css.getPropertyValue(name).trim();
    const full = range.value;
    const svg = buildGanttSvg({
      items: items.value,
      range: full,
      zoom: zoom.value,
      ticks: headerTicks(zoom.value, full.start, full.end, locale.value, quarterLabel),
      critical: critical.value,
      colours: {
        background: token('--color-background'),
        surface: token('--color-surface'),
        text: token('--color-text-primary'),
        textSecondary: token('--color-text-secondary'),
        border: token('--color-border-subtle'),
        accent: token('--color-accent'),
        critical: token('--color-error'),
        arrow: token('--color-border-strong'),
      },
      fontFamily: token('--font-family'),
      untitled: t('databases.gantt.untitled'),
    });
    const name = databasesStore.activeView?.name || 'gantt';
    await downloadGanttPng(svg, `${name}-${formatDay(todayDay)}.png`);
  } catch {
    toast.error(t('databases.gantt.exportFailed'));
  } finally {
    exporting.value = false;
  }
}

function barStyle(bar: GanttBar) {
  const r = shown(bar);
  if (bar.milestone) {
    // A diamond centred on its day
    return {
      left: `${LIST_WIDTH + xOf(r.start) + dayWidth.value / 2 - 7}px`,
      '--bar-colour': bar.colour ?? 'var(--color-accent)',
    };
  }
  return {
    left: `${LIST_WIDTH + xOf(r.start)}px`,
    width: `${Math.max((r.end - r.start + 1) * dayWidth.value, 4)}px`,
    '--bar-colour': bar.colour ?? 'var(--color-accent)',
    '--bar-progress': `${bar.progress ?? 0}%`,
  };
}

// Template values, worked out here so the template only binds them
const hasDependencies = computed(() => config.value.dependency !== null);
/** null hides the switch: with no dependency property there is no critical path. */
const criticalPathToggle = computed(() =>
  hasDependencies.value ? config.value.showCriticalPath : null
);
const canExport = computed(() => !exporting.value && hasDatedRows.value);
const headerToday = computed(() => (zoom.value === 'day' ? todayDay : null));
const pickerStyle = computed(() => ({
  top: `${pickerFor.value?.top ?? 0}px`,
  left: `${scrollLeft.value + LIST_WIDTH - 40}px`,
}));
const pickerTitle = computed(() => titles.value.get(pickerFor.value?.id ?? '') ?? '');

const layoutVars = {
  '--gantt-list-width': `${LIST_WIDTH}px`,
  '--gantt-header-height': `${HEADER_HEIGHT}px`,
  '--gantt-row-height': `${ROW_HEIGHT}px`,
};

function labelStyle(bar: GanttBar) {
  const r = shown(bar);
  const right = bar.milestone ? xOf(r.start) + dayWidth.value / 2 + 10 : xOf(r.end + 1);
  return { left: `${LIST_WIDTH + right + 6}px` };
}
</script>

<template>
  <div ref="rootRef" class="gantt-view" :style="layoutVars">
    <GanttSettings :config="config" :options="slotOptions" @set="setSlot" />

    <template v-if="config.start">
      <GanttToolbar
        :zoom="zoom"
        :critical-path="criticalPathToggle"
        :can-export="canExport"
        @today="scrollToDay(todayDay)"
        @zoom="setZoom"
        @critical-path="(show) => saveConfig({ showCriticalPath: show })"
        @export="exportPng"
      />

      <p v-if="cycle" class="gantt-banner" role="alert">
        {{ t('databases.gantt.cycleBanner', { loop: cycleText }) }}
      </p>

      <p v-if="!hasDatedRows" class="gantt-empty">{{ t('databases.gantt.noDates') }}</p>

      <!-- Chart -->
      <div ref="scrollRef" class="gantt-scroll" @scroll.passive="onScroll">
        <div
          class="gantt-canvas"
          :style="{
            width: `${LIST_WIDTH + timelineWidth}px`,
            height: `${HEADER_HEIGHT + bodyHeight}px`,
          }"
        >
          <GanttTimeHeader
            :ticks="ticks"
            :range-start="range.start"
            :day-width="dayWidth"
            :today="headerToday"
            :width="LIST_WIDTH + timelineWidth"
          />

          <!-- Grid lines and today -->
          <div class="gantt-grid" :style="{ top: `${HEADER_HEIGHT}px`, height: `${bodyHeight}px` }">
            <div
              v-for="tick in ticks.minor"
              :key="`g${tick.day}`"
              class="gantt-grid__line"
              :style="{ left: `${LIST_WIDTH + xOf(tick.day)}px` }"
            ></div>
            <div
              class="gantt-today"
              :style="{ left: `${LIST_WIDTH + xOf(todayDay) + dayWidth / 2}px` }"
            ></div>
          </div>

          <GanttArrows
            :arrows="arrows"
            :style="{ top: `${HEADER_HEIGHT}px`, left: `${LIST_WIDTH}px` }"
            :width="timelineWidth"
            :height="bodyHeight"
          />

          <!-- Rows (virtualised) -->
          <GanttTaskRow
            v-for="row in visibleRows"
            :key="row.key"
            :style="row.style"
            :item="row.item"
            :show-dependencies="hasDependencies"
            :bar-style="row.barStyle"
            :label-style="row.labelStyle"
            :bar-label="row.barLabel"
            :critical="row.critical"
            :moving="row.moving"
            :busy="saving"
            @bar-pointerdown="(event, mode) => onBarPointerDown(event, barOf(row), mode)"
            @bar-keydown="(event) => onBarKeydown(event, barOf(row))"
            @edit-dependencies="openPicker(row.key, row.index)"
          />

          <GanttDependencyPicker
            v-if="pickerFor"
            :key="pickerFor.id"
            :style="pickerStyle"
            :task-id="pickerFor.id"
            :task-title="pickerTitle"
            :nodes="dependencyNodes"
            :titles="titles"
            :selected="pickerSelected"
            @save="saveDependencies"
            @close="pickerFor = null"
          />
        </div>
      </div>

      <p class="gantt-hint">{{ t('databases.gantt.keyboardHint') }}</p>
      <p class="sr-only" aria-live="polite">{{ announcement }}</p>
    </template>
  </div>
</template>

<style scoped>
.gantt-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* Toolbar */

.gantt-banner {
  margin: 0;
  padding: var(--space-2) var(--space-6);
  font-size: var(--text-sm);
  color: var(--color-error);
  background: var(--color-error-subtle);
  border-bottom: 1px solid var(--color-border-subtle);
}

.gantt-empty,
.gantt-hint {
  margin: 0;
  padding: var(--space-2) var(--space-6);
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

/* Chart */
.gantt-scroll {
  /* Time runs left to right in every locale: scroll maths and sticky columns assume it */
  direction: ltr;
  position: relative;
  flex: 1;
  min-height: 240px;
  overflow: auto;
  overscroll-behavior: contain;
}

.gantt-canvas {
  position: relative;
}

.gantt-grid {
  position: absolute;
  left: 0;
  right: 0;
  pointer-events: none;
}

.gantt-grid__line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--color-border-subtle);
}

.gantt-today {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--color-accent);
  opacity: 0.6;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
</style>
