import { describe, it, expect } from 'vitest';
import { bulkUpdateRowsSchema, BULK_ROW_UPDATE_MAX } from '../index';

describe('bulkUpdateRowsSchema', () => {
  it('accepts a list of rows with cells', () => {
    const result = bulkUpdateRowsSchema.safeParse({
      rows: [
        { rowId: 'r1', cells: { start: '2026-11-30' } },
        { rowId: 'r2', cells: { start: '2026-12-01' } },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('refuses an empty batch', () => {
    expect(bulkUpdateRowsSchema.safeParse({ rows: [] }).success).toBe(false);
  });

  it('refuses more rows than the maximum', () => {
    const rows = Array.from({ length: BULK_ROW_UPDATE_MAX + 1 }, (_, i) => ({
      rowId: `r${i}`,
      cells: {},
    }));
    expect(bulkUpdateRowsSchema.safeParse({ rows }).success).toBe(false);
  });

  it('accepts exactly the maximum', () => {
    const rows = Array.from({ length: BULK_ROW_UPDATE_MAX }, (_, i) => ({
      rowId: `r${i}`,
      cells: {},
    }));
    expect(bulkUpdateRowsSchema.safeParse({ rows }).success).toBe(true);
  });

  it('refuses a duplicate rowId', () => {
    const result = bulkUpdateRowsSchema.safeParse({
      rows: [
        { rowId: 'r1', cells: { a: 1 } },
        { rowId: 'r1', cells: { a: 2 } },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('refuses a row with no cells object or an empty rowId', () => {
    expect(bulkUpdateRowsSchema.safeParse({ rows: [{ rowId: 'r1' }] }).success).toBe(false);
    expect(bulkUpdateRowsSchema.safeParse({ rows: [{ rowId: '', cells: {} }] }).success).toBe(
      false
    );
  });
});
