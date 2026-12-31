import { describe, it, expect } from 'vitest';
import { isBlockedUpload } from '../upload-rules.js';

describe('isBlockedUpload', () => {
  it('blocks by type and by extension, in any case', () => {
    expect(isBlockedUpload('image/svg+xml', 'a.png')).toBe(true);
    expect(isBlockedUpload('image/png', 'a.SVG')).toBe(true);
    expect(isBlockedUpload('text/plain', 'run.sh')).toBe(true);
  });

  it('permits other files, also with no extension', () => {
    expect(isBlockedUpload('image/png', 'a.png')).toBe(false);
    expect(isBlockedUpload('application/pdf', 'svg')).toBe(false);
    expect(isBlockedUpload('text/plain', '.html')).toBe(false);
  });
});
