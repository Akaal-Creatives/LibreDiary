import { describe, expect, it } from 'vitest';
import {
  ENTRY_KIND_SNAPSHOT,
  ENTRY_KIND_UPDATE,
  ENTRY_OVERHEAD_BYTES,
  ENTRY_VERSION,
  SyncEntryError,
  envelopeDocumentName,
  keyEpochOfSuffix,
  readEntryKind,
} from '../sync-entry';

function entry(version: number, kind: number, length = ENTRY_OVERHEAD_BYTES): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes[0] = version;
  bytes[1] = kind;
  return bytes;
}

describe('readEntryKind', () => {
  it('reads both kinds, also of an entry that seals nothing', () => {
    expect(readEntryKind(entry(ENTRY_VERSION, ENTRY_KIND_UPDATE))).toBe(ENTRY_KIND_UPDATE);
    expect(readEntryKind(entry(ENTRY_VERSION, ENTRY_KIND_SNAPSHOT, 500))).toBe(ENTRY_KIND_SNAPSHOT);
  });

  it.each([
    ['no bytes', new Uint8Array(0)],
    ['no room for the tag', entry(ENTRY_VERSION, ENTRY_KIND_UPDATE, ENTRY_OVERHEAD_BYTES - 1)],
    ['an unknown version', entry(2, ENTRY_KIND_UPDATE)],
    ['an unknown kind', entry(ENTRY_VERSION, 2)],
  ])('refuses %s', (_name, bytes) => {
    expect(() => readEntryKind(bytes)).toThrow(SyncEntryError);
  });
});

describe('envelopeDocumentName', () => {
  it('joins the parts and the format', () => {
    expect(envelopeDocumentName('org', 'page', 'line')).toBe('org/page/line/e2ee2');
    expect(envelopeDocumentName('org', 'page', 'line', 1)).toBe('org/page/line/e2ee2');
    expect(envelopeDocumentName('org', 'page', 'line', 12)).toBe('org/page/line/e2ee2.12');
    for (const wrong of [0, -1, 1.5, NaN]) {
      expect(() => envelopeDocumentName('org', 'page', 'line', wrong)).toThrow();
    }
    expect(keyEpochOfSuffix('e2ee2')).toBe(1);
    expect(keyEpochOfSuffix('e2ee2.12')).toBe(12);
    for (const wrong of ['', 'e2ee', 'e2ee2.', 'e2ee2.0', 'e2ee2.1', 'e2ee2.02', 'e2ee2.x']) {
      expect(keyEpochOfSuffix(wrong)).toBeNull();
    }
  });

  it.each([
    ['', 'page', 'line'],
    ['org', 'a/b', 'line'],
    ['org', 'page', ''],
  ])('refuses the parts %j %j %j', (org, page, lineage) => {
    expect(() => envelopeDocumentName(org, page, lineage)).toThrow();
  });
});
