import { describe, it, expect } from 'vitest';
import { pdfHighlightSchema, pdfMarginNoteSchema } from '../index';

const highlight = {
  id: 'h1',
  start: 4,
  end: 9,
  text: 'quick',
  colour: 'yellow',
  note: '',
  createdBy: 'Anna',
  createdAt: '2026-11-29T10:00:00.000Z',
};

const note = {
  id: 'n1',
  pageNumber: 2,
  yPosition: 0.4,
  content: '<p>Check <strong>this</strong></p>',
  createdBy: 'Anna',
  createdAt: '2026-11-29T10:00:00.000Z',
};

describe('pdfHighlightSchema', () => {
  it('accepts a highlight', () => {
    expect(pdfHighlightSchema.parse(highlight)).toEqual(highlight);
  });

  it.each([
    ['an empty range', { start: 5, end: 5 }],
    ['a reversed range', { start: 9, end: 4 }],
    ['a negative start', { start: -1 }],
    ['a fractional offset', { end: 8.5 }],
    ['an unknown colour', { colour: 'red' }],
    ['no note', { note: undefined }],
  ])('refuses %s', (_label, change) => {
    expect(pdfHighlightSchema.safeParse({ ...highlight, ...change }).success).toBe(false);
  });
});

describe('pdfMarginNoteSchema', () => {
  it('accepts a margin note', () => {
    expect(pdfMarginNoteSchema.parse(note)).toEqual(note);
  });

  it.each([
    ['page 0', { pageNumber: 0 }],
    ['a position below the page', { yPosition: 1.2 }],
    ['a position above the page', { yPosition: -0.1 }],
    ['no content', { content: undefined }],
  ])('refuses %s', (_label, change) => {
    expect(pdfMarginNoteSchema.safeParse({ ...note, ...change }).success).toBe(false);
  });
});
