import { describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { formatRefusal, readableState, SealedStateError } from '../format-refusal';
import { copyLineage, syncFormatOf } from '../sync-format';

describe('readableState()', () => {
  it('gives the bytes of a readable state only', () => {
    expect(readableState({ state: 'AAA=' })).toBe('AAA=');
    expect(readableState({ state: 'AAA=', yjsFormat: 1 })).toBe('AAA=');
    expect(() => readableState({ state: 'AAA=', yjsFormat: 2 })).toThrow(SealedStateError);
    expect(() => readableState({ state: 'AAA=', yjsFormat: 3 })).toThrow(SealedStateError);
  });
});

describe('formatRefusal()', () => {
  it('has a text for the refusals of the format, and for nothing else', () => {
    const refused = new ApiError('CONTENT_FORMAT_NOT_SUPPORTED', 'no');
    expect(formatRefusal(refused)).toContain('not available yet');
    expect(formatRefusal(new SealedStateError())).toContain('not available yet');
    expect(formatRefusal(new ApiError('CONFLICT', 'no'))).toBeNull();
    expect(formatRefusal(new Error('x'))).toBeNull();
  });
});

describe('the format of a workspace', () => {
  it('is readable when it is absent, and unknown above 2', () => {
    const of = (contentFormat?: number) => syncFormatOf({ contentFormat } as never);
    expect([of(), of(1), of(2), of(3)]).toEqual(['readable', 'readable', 'envelope', 'unknown']);
  });

  it('gives sealed copies a name of their own on the device', () => {
    expect(copyLineage('L1', null)).toBe('L1');
    expect(copyLineage('L1', 1)).toBe('L1~e2ee2');
    // Each later key has a name of its own: its entries never meet those of another key
    expect(copyLineage('L1', 2)).toBe('L1~e2ee2.2');
    expect(() => copyLineage('L1', 0)).toThrow();
  });
});
