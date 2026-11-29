/**
 * Database view row pipeline: filters and sorts from a view config.
 * Used by the database views and by chart blocks, so both show the same rows.
 */

export interface ViewFilter {
  propertyId: string;
  operator: string;
  value: unknown;
}

export interface ViewSort {
  propertyId: string;
  direction: 'asc' | 'desc';
}

interface RowWithCells {
  position: number;
  cells: Record<string, unknown>;
}

type FilterPredicate = (cell: unknown, filter: unknown) => boolean;

const lowerText = (value: unknown): string => String(value ?? '').toLowerCase();
const plainText = (value: unknown): string => String(value ?? '');

const FILTER_PREDICATES: Record<string, FilterPredicate> = {
  contains: (cell, filter) => lowerText(cell).includes(lowerText(filter)),
  equals: (cell, filter) => lowerText(cell) === lowerText(filter),
  not_equals: (cell, filter) => lowerText(cell) !== lowerText(filter),
  is_empty: (cell) => !cell,
  is_not_empty: (cell) => !!cell,
  gt: (cell, filter) => Number(cell) > Number(filter),
  lt: (cell, filter) => Number(cell) < Number(filter),
  gte: (cell, filter) => Number(cell) >= Number(filter),
  lte: (cell, filter) => Number(cell) <= Number(filter),
  is: (cell, filter) => cell === filter,
  is_not: (cell, filter) => cell !== filter,
  before: (cell, filter) => plainText(cell) < plainText(filter),
  after: (cell, filter) => plainText(cell) > plainText(filter),
  is_checked: (cell) => cell === true,
  is_unchecked: (cell) => cell !== true,
};

export function applyViewFilter(
  cellValue: unknown,
  operator: string,
  filterValue: unknown
): boolean {
  const predicate = Object.hasOwn(FILTER_PREDICATES, operator)
    ? FILTER_PREDICATES[operator]
    : undefined;
  // Unknown operators keep the row: a filter saved by a newer client must not hide data.
  return predicate ? predicate(cellValue, filterValue) : true;
}

export function compareCellValues(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;

  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }

  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b);
  }

  return String(a).localeCompare(String(b));
}

/**
 * Order rows by position, then apply the view's filters and sorts.
 * Returns a new array; the input is not changed.
 */
export function applyViewToRows<T extends RowWithCells>(
  rows: readonly T[],
  config: Record<string, unknown> | null | undefined
): T[] {
  let result = [...rows].sort((a, b) => a.position - b.position);
  if (!config) return result;

  const filters = config.filters as ViewFilter[] | undefined;
  if (Array.isArray(filters) && filters.length > 0) {
    result = result.filter((row) =>
      filters.every((filter) =>
        applyViewFilter(row.cells[filter.propertyId], filter.operator, filter.value)
      )
    );
  }

  const sorts = config.sorts as ViewSort[] | undefined;
  if (Array.isArray(sorts) && sorts.length > 0) {
    result = [...result].sort((a, b) => {
      for (const sort of sorts) {
        const cmp = compareCellValues(a.cells[sort.propertyId], b.cells[sort.propertyId]);
        if (cmp !== 0) return sort.direction === 'asc' ? cmp : -cmp;
      }
      return 0;
    });
  }

  return result;
}
