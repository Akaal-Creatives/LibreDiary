import DOMPurify from 'dompurify';

/** Key of the Yjs entries (annotations, highlights, margin notes) of one PDF page. */
export function pdfPageTarget(fileId: string, pageNumber: number): string {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new RangeError(`PDF page numbers start at 1, got ${pageNumber}`);
  }
  return `${fileId}:${pageNumber}`;
}

/** A new entry id. Ids never contain the map key separator "|". */
export function newEntryId(prefix: 'hl' | 'note'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const NOTE_TAGS = ['p', 'br', 'strong', 'em', 's', 'code', 'ul', 'ol', 'li'];

/** Margin note HTML comes from the shared document: keep only the marks the editor makes. */
export function sanitiseNoteHtml(html: string): string {
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: NOTE_TAGS, ALLOWED_ATTR: [] });
}
