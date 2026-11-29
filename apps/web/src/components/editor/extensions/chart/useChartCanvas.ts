import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { Ref } from 'vue';
import type { ChartType } from '@librediary/shared';
import { chartFileStem, downloadPng, downloadSvg } from './chartExport';
import type { ChartData, ChartHandle, ChartTheme } from './chartRenderer';

const SERIES_SLOTS = 8;

/** Read the chart colours from the theme tokens on :root (they follow data-theme). */
function readChartTheme(): ChartTheme {
  const style = getComputedStyle(document.documentElement);
  const v = (name: string) => style.getPropertyValue(name).trim();
  const series = Array.from({ length: SERIES_SLOTS }, (_, i) => v(`--color-chart-${i + 1}`)).filter(
    Boolean
  );
  if (series.length === 0) throw new Error('Chart colour tokens --color-chart-* are missing');
  return {
    series,
    text: v('--color-text-primary'),
    textSecondary: v('--color-text-secondary'),
    border: v('--color-border'),
    surface: v('--color-surface'),
    fontFamily: style.fontFamily,
  };
}

interface CanvasInput {
  el: Ref<HTMLElement | null>;
  data: Ref<ChartData | null>;
  type: Ref<ChartType | null>;
  visible: Ref<boolean>;
  fileName: Ref<string>;
}

/**
 * Draw the chart into `el` while `visible`. ECharts loads on demand the first time,
 * redraws on data and theme changes, and is disposed when the element goes away.
 */
export function useChartCanvas({ el, data, type, visible, fileName }: CanvasInput) {
  const handle = shallowRef<ChartHandle | null>(null);
  const renderFailed = ref(false);
  const exportFailed = ref(false);
  const themeTick = ref(0);
  let themeObserver: MutationObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let mounting: Promise<void> | null = null;

  function dispose() {
    resizeObserver?.disconnect();
    resizeObserver = null;
    handle.value?.dispose();
    handle.value = null;
  }

  async function mount(target: HTMLElement, chartType: ChartType, chartData: ChartData) {
    const mod = await import('./chartRenderer');
    if (el.value !== target) return; // The element went away while ECharts loaded.
    handle.value = mod.mountChart(target, chartType, chartData, readChartTheme());
    resizeObserver = new ResizeObserver(() => handle.value?.resize());
    resizeObserver.observe(target);
  }

  async function draw(): Promise<void> {
    await nextTick();
    // A redraw during the first load waits for it, then updates instead of mounting twice.
    if (mounting) return mounting.then(draw, draw);
    const target = el.value;
    if (!visible.value || !target || !data.value || !type.value) return;
    try {
      if (handle.value) handle.value.update(type.value, data.value, readChartTheme());
      else
        await (mounting = mount(target, type.value, data.value).finally(() => (mounting = null)));
      renderFailed.value = false;
    } catch (err) {
      console.error('Chart block: render failed', err);
      renderFailed.value = true;
    }
  }

  watch([data, type, themeTick], () => void draw(), { flush: 'post' });
  // A hidden chart (table view, edit form) loses its element, so drop its handle.
  watch(visible, (shown) => (shown ? void draw() : dispose()), { flush: 'post' });

  onMounted(() => {
    themeObserver = new MutationObserver(() => themeTick.value++);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    void draw();
  });
  onBeforeUnmount(() => {
    themeObserver?.disconnect();
    dispose();
  });

  function exportSvg() {
    if (handle.value) downloadSvg(handle.value.toSvg(), chartFileStem(fileName.value));
  }

  async function exportPng() {
    const target = el.value;
    if (!handle.value || !target) return;
    exportFailed.value = false;
    try {
      const size = { width: target.clientWidth, height: target.clientHeight };
      const stem = chartFileStem(fileName.value);
      await downloadPng(handle.value.toSvg(), stem, size, readChartTheme().surface);
    } catch (err) {
      console.error('Chart block: PNG export failed', err);
      exportFailed.value = true;
    }
  }

  return { renderFailed, exportFailed, exportSvg, exportPng };
}
