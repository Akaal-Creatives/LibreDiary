import { describe, it, expect } from 'vitest';
import { seedClientId, YJS_FIELD } from '../seedYDoc';

describe('YJS_FIELD', () => {
  it('names the fragment the collaboration extension binds to', () => {
    expect(YJS_FIELD).toBe('default');
  });
});

describe('seedClientId', () => {
  it('returns the same uint32 for the same HTML', () => {
    const id = seedClientId('<p>Hello</p>');
    expect(id).toBe(seedClientId('<p>Hello</p>'));
    expect(Number.isInteger(id)).toBe(true);
    expect(id).toBeGreaterThanOrEqual(0);
    expect(id).toBeLessThanOrEqual(0xffffffff);
  });

  it('returns a different value for different HTML', () => {
    expect(seedClientId('<p>A</p>')).not.toBe(seedClientId('<p>B</p>'));
  });
});
