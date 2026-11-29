/**
 * ECharts wrapper for the chart block. Import this module only with a dynamic
 * import(), so ECharts loads only on pages that contain a chart.
 */
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import {
  AriaComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';
import type { ChartType } from '@librediary/shared';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  AriaComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  SVGRenderer,
]);

export interface ChartTheme {
  series: string[];
  text: string;
  textSecondary: string;
  border: string;
  surface: string;
  fontFamily: string;
}

export interface ChartData {
  labels: string[];
  values: number[];
  seriesName: string;
}

export interface ChartHandle {
  update(type: ChartType, data: ChartData, theme: ChartTheme): void;
  resize(): void;
  toSvg(): string;
  dispose(): void;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  );
}

export function buildChartOption(
  type: ChartType,
  data: ChartData,
  theme: ChartTheme
): echarts.EChartsCoreOption {
  const [primary] = theme.series;
  if (!primary) throw new Error('Chart theme needs at least one series colour');

  const base = {
    animation: !prefersReducedMotion(),
    aria: { enabled: true },
    backgroundColor: 'transparent',
    textStyle: { color: theme.text, fontFamily: theme.fontFamily },
    tooltip: {
      trigger: type === 'pie' || type === 'doughnut' ? 'item' : 'axis',
      backgroundColor: theme.surface,
      borderColor: theme.border,
      textStyle: { color: theme.text },
    },
  };

  if (type === 'pie' || type === 'doughnut') {
    return {
      ...base,
      color: theme.series,
      legend: { bottom: 0, type: 'scroll', textStyle: { color: theme.textSecondary } },
      series: [
        {
          name: data.seriesName,
          type: 'pie',
          radius: type === 'doughnut' ? ['45%', '70%'] : '70%',
          center: ['50%', '45%'],
          itemStyle: { borderColor: theme.surface, borderWidth: 2 },
          label: { color: theme.text },
          data: data.labels.map((name, i) => ({ name, value: data.values[i] ?? 0 })),
        },
      ],
    };
  }

  const axisLine = { lineStyle: { color: theme.border } };
  const common = {
    ...base,
    color: [primary],
    grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true },
    xAxis: {
      type: 'category',
      data: data.labels,
      axisLine,
      axisTick: { show: false },
      axisLabel: { color: theme.textSecondary, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      axisLine: { show: false },
      axisLabel: { color: theme.textSecondary },
      splitLine: { lineStyle: { color: theme.border } },
    },
  };

  switch (type) {
    case 'bar':
      return {
        ...common,
        series: [
          {
            name: data.seriesName,
            type: 'bar',
            barMaxWidth: 40,
            itemStyle: { borderRadius: [4, 4, 0, 0] },
            data: data.values,
          },
        ],
      };
    case 'line':
    case 'area':
    case 'burndown':
      return {
        ...common,
        series: [
          {
            name: data.seriesName,
            type: 'line',
            step: type === 'burndown' ? 'end' : undefined,
            lineStyle: { width: 2 },
            symbol: 'circle',
            symbolSize: 8,
            // A surface ring keeps markers apart from the line in both themes.
            itemStyle: { borderColor: theme.surface, borderWidth: 2 },
            showSymbol: data.values.length <= 60,
            areaStyle: type === 'area' ? { opacity: 0.2 } : undefined,
            data: data.values,
          },
        ],
      };
  }
}

export function mountChart(
  el: HTMLElement,
  type: ChartType,
  data: ChartData,
  theme: ChartTheme
): ChartHandle {
  const chart = echarts.init(el, null, { renderer: 'svg' });
  chart.setOption(buildChartOption(type, data, theme));
  let currentType = type;

  return {
    update(nextType, nextData, nextTheme) {
      // Merge for data refreshes, so a periodic reload does not replay the entry animation.
      // A new chart type has a different option shape, so replace it.
      chart.setOption(buildChartOption(nextType, nextData, nextTheme), {
        notMerge: nextType !== currentType,
      });
      currentType = nextType;
    },
    resize() {
      chart.resize();
    },
    toSvg() {
      return chart.renderToSVGString();
    },
    dispose() {
      chart.dispose();
    },
  };
}
