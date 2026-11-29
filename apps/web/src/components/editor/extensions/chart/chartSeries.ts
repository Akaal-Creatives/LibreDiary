/**
 * Turn loaded rows and a chart config into the labels and values the renderer draws.
 * Pure functions: no Vue, no DOM. Text comes back as i18n keys or through `t`.
 */
import {
  aggregateChartRows,
  burndownSeries,
  CHART_MAX_CATEGORIES,
  CHART_MAX_SLICES,
} from '@librediary/shared';
import type {
  ChartAggregation,
  ChartBlockConfig,
  ChartType,
  DatabaseProperty,
  DatabaseRow,
  DatabaseWithRelations,
} from '@librediary/shared';
import { formatDay, formatGroupLabel } from './chartLabels';
import type { ChartLabelContext } from './chartLabels';
import type { ChartData } from './chartRenderer';

export const CHART_DATE_TYPES = new Set(['DATE', 'CREATED_TIME', 'UPDATED_TIME']);

export interface ChartProperties {
  groupBy: DatabaseProperty | null;
  value: DatabaseProperty | null;
  date: DatabaseProperty | null;
}

function findProperty(db: DatabaseWithRelations, id: string | null): DatabaseProperty | null {
  return id ? (db.properties.find((p) => p.id === id) ?? null) : null;
}

export function resolveChartProperties(
  db: DatabaseWithRelations,
  config: ChartBlockConfig
): ChartProperties {
  return {
    groupBy: findProperty(db, config.groupByPropertyId),
    value: findProperty(db, config.valuePropertyId),
    date: findProperty(db, config.datePropertyId),
  };
}

export type ChartProblem =
  | 'chartBlock.problemDateProperty'
  | 'chartBlock.problemGroupBy'
  | 'chartBlock.problemValueProperty';

/** A setting that points at a property which is gone or has the wrong type. */
export function chartConfigProblem(
  config: ChartBlockConfig,
  props: ChartProperties
): ChartProblem | null {
  if (config.chartType === 'burndown') {
    const ok = props.date !== null && CHART_DATE_TYPES.has(props.date.type);
    return ok ? null : 'chartBlock.problemDateProperty';
  }
  if (config.groupByPropertyId && !props.groupBy) return 'chartBlock.problemGroupBy';
  if (config.aggregation !== 'count' && props.value?.type !== 'NUMBER') {
    return 'chartBlock.problemValueProperty';
  }
  return null;
}

type Translate = ChartLabelContext['t'];

function seriesName(t: Translate, aggregation: ChartAggregation, value: DatabaseProperty | null) {
  const property = value?.name ?? '';
  switch (aggregation) {
    case 'count':
      return t('chartBlock.aggregationCount');
    case 'sum':
      return t('chartBlock.seriesSum', { property });
    case 'avg':
      return t('chartBlock.seriesAvg', { property });
  }
}

function maxGroupsFor(type: ChartType): number {
  return type === 'pie' || type === 'doughnut' ? CHART_MAX_SLICES : CHART_MAX_CATEGORIES;
}

/**
 * Build the series for a valid config. Call `chartConfigProblem` first: a config
 * with a problem is a programmer error here.
 */
export function buildChartSeries(
  rows: readonly DatabaseRow[],
  config: ChartBlockConfig,
  props: ChartProperties,
  ctx: ChartLabelContext,
  today: string
): ChartData {
  if (config.chartType === 'burndown') {
    if (!props.date) throw new Error('buildChartSeries: burndown without a date property');
    const points = burndownSeries(rows, props.date, today);
    return {
      labels: points.map((p) => formatDay(p.day, ctx.locale)),
      values: points.map((p) => p.remaining),
      seriesName: ctx.t('chartBlock.seriesRemaining'),
    };
  }
  const groups = aggregateChartRows(rows, {
    groupBy: props.groupBy,
    aggregation: config.aggregation,
    valueProperty: config.aggregation === 'count' ? null : props.value,
    maxGroups: maxGroupsFor(config.chartType),
  });
  return {
    labels: groups.map((g) => formatGroupLabel(g.key, props.groupBy, ctx)),
    values: groups.map((g) => Math.round(g.value * 100) / 100),
    seriesName: seriesName(ctx.t, config.aggregation, props.value),
  };
}
