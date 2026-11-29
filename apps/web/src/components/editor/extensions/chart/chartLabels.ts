import type { ChartGroupKey, DatabaseProperty } from '@librediary/shared';

export interface ChartLabelContext {
  t: (key: string, params?: Record<string, unknown>) => string;
  locale: string;
  /** user id -> display name, for PERSON and CREATED_BY groups */
  personName: (userId: string) => string | null;
}

/** Text shown for one group on the axis, legend and table. */
export function formatGroupLabel(
  key: ChartGroupKey,
  property: DatabaseProperty | null,
  ctx: ChartLabelContext
): string {
  switch (key.kind) {
    case 'empty':
      return ctx.t('chartBlock.groupEmpty');
    case 'checked':
      return ctx.t('chartBlock.groupChecked');
    case 'unchecked':
      return ctx.t('chartBlock.groupUnchecked');
    case 'other':
      return ctx.t('chartBlock.groupOther');
    case 'all':
      return ctx.t('chartBlock.groupAll');
    case 'value':
      break;
  }

  const value = key.value;
  switch (property?.type) {
    case 'DATE':
    case 'CREATED_TIME':
    case 'UPDATED_TIME':
      return formatDay(value, ctx.locale);
    case 'PERSON':
    case 'CREATED_BY':
    case 'UPDATED_BY':
      return ctx.personName(value) ?? value;
    default:
      return value;
  }
}

/** YYYY-MM-DD (UTC) shown as a date in the reader's locale, the same style as date cells. */
export function formatDay(day: string, locale: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
