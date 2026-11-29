// @vitest-environment jsdom
// DOMPurify needs browser parsing; jsdom matches it, happy-dom does not.
import { describe, it, expect } from 'vitest';
import { newEntryId, pdfPageTarget, sanitiseNoteHtml } from '../pdfEntries';

describe('pdfEntries', () => {
  it('keeps the marks a margin note can have', () => {
    const html = '<p>Ask <strong>legal</strong> <em>today</em></p><ul><li>one</li></ul>';
    expect(sanitiseNoteHtml(html)).toBe(html);
  });

  it('removes script, handlers, links and images from a margin note', () => {
    const html =
      '<p onclick="alert(1)">Hi<img src=x onerror="alert(2)"><script>alert(3)</script>' +
      '<a href="javascript:alert(4)">x</a><iframe src="//evil"></iframe></p>';
    expect(sanitiseNoteHtml(html)).toBe('<p>Hix</p>');
  });

  it('keys a PDF page and refuses a page that cannot exist', () => {
    expect(pdfPageTarget('file-1', 3)).toBe('file-1:3');
    expect(() => pdfPageTarget('file-1', 0)).toThrow(RangeError);
    expect(() => pdfPageTarget('file-1', 2.5)).toThrow(RangeError);
  });

  it('makes ids without the map key separator', () => {
    expect(newEntryId('hl')).toMatch(/^hl-\d+-[a-z0-9]+$/);
    expect(newEntryId('note')).not.toContain('|');
  });
});
