import { describe, it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { assertSafeEntryName, readNotionZip, ZipImportError } from '../zip-reader.js';
import { fixtureZip, zipOf } from './helpers.js';

const limits = { maxEntries: 10, maxEntryBytes: 1024, maxTotalBytes: 4096 };

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ZipImportError) return error.code;
    throw error;
  }
  throw new Error('expected a ZipImportError');
}

describe('readNotionZip', () => {
  it('reads every file of a Notion export', () => {
    const files = readNotionZip(fixtureZip('markdown'));
    expect([...files.keys()].sort()).toEqual([
      'Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8.md',
      'Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8/Retro notes aaaabbbbccccddddeeeeffff00001111.md',
      'Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8/Tasks 11112222333344445555666677778888.csv',
      'Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8/Tasks 11112222333344445555666677778888_all.csv',
      'Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8/board.png',
    ]);
  });

  it('opens a zip of zips one level deep and drops macOS junk', () => {
    const inner = zipOf({ 'Page.md': '# Page' });
    const files = readNotionZip(
      zipOf({ 'Export-1-Part-1.zip': inner, '__MACOSX/._x': 'junk', '.DS_Store': 'junk' })
    );
    expect([...files.keys()]).toEqual(['Page.md']);
  });

  it('refuses a file that is not a zip', () => {
    expect(codeOf(() => readNotionZip(strToU8('# just markdown')))).toBe('NOT_A_ZIP');
  });

  it('refuses a damaged zip', () => {
    const zip = zipOf({ 'Page.md': 'x'.repeat(500) });
    expect(codeOf(() => readNotionZip(zip.slice(0, 40)))).toBe('NOT_A_ZIP');
  });

  it('refuses zips nested two levels deep', () => {
    const deep = zipOf({ 'inner.zip': zipOf({ 'Page.md': '# x' }) });
    expect(codeOf(() => readNotionZip(zipOf({ 'outer.zip': deep })))).toBe('NOT_A_ZIP');
  });

  it('refuses path traversal anywhere in the archive', () => {
    const zip = zipSync({ 'Page.md': strToU8('# ok'), '../../etc/cron.d/evil': strToU8('x') });
    expect(codeOf(() => readNotionZip(zip))).toBe('ZIP_UNSAFE_PATH');
  });

  it('refuses a zip bomb by counting inflated bytes, not declared sizes', () => {
    // 1 MB of zeros compresses to about 1 KB.
    const bomb = zipSync({ 'Page.md': new Uint8Array(1024 * 1024) }, { level: 9 });
    expect(bomb.length).toBeLessThan(4096);
    expect(codeOf(() => readNotionZip(bomb, limits))).toBe('ZIP_TOO_LARGE');
  });

  it('refuses when the total inflated size passes the limit', () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 5; i++) entries[`p${i}.md`] = new Uint8Array(1000);
    expect(codeOf(() => readNotionZip(zipSync(entries), limits))).toBe('ZIP_TOO_LARGE');
  });

  it('refuses too many entries', () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 11; i++) entries[`p${i}.md`] = strToU8('x');
    expect(codeOf(() => readNotionZip(zipSync(entries), limits))).toBe('ZIP_TOO_MANY_FILES');
  });
});

describe('assertSafeEntryName', () => {
  it.each(['../x', 'a/../../x', '/etc/passwd', 'C:/x', 'a\\b', 'a\0b', ''])(
    'refuses %j',
    (name) => {
      expect(codeOf(() => assertSafeEntryName(name))).toBe('ZIP_UNSAFE_PATH');
    }
  );

  it.each(['Page.md', 'Folder abc/image.png', 'a/b/c..d.md'])('accepts %j', (name) => {
    expect(() => assertSafeEntryName(name)).not.toThrow();
  });
});
