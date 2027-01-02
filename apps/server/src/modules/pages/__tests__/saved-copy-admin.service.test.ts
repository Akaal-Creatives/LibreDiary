import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCutoff } from '../saved-copy-admin.service.js';

const SRC = fileURLToPath(new URL('../../..', import.meta.url));

/** Every source file of the server, without tests and generated code. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === '__tests__' || name === 'generated' ? [] : sourceFiles(path);
    }
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles(SRC)
    .filter((path) => pattern.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path))
    .sort();
}

describe('parseCutoff', () => {
  const now = new Date('2026-12-10T12:00:00Z');

  it('takes a past ISO 8601 UTC time', () => {
    expect(parseCutoff('2026-12-01T00:00:00Z', now)).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(parseCutoff('2026-12-01T00:00:00.500Z', now).getTime()).toBe(
      Date.parse('2026-12-01T00:00:00.500Z')
    );
    expect(parseCutoff('2026-12-10T12:00:00Z', now)).toEqual(now);
  });

  it.each([
    ['nothing', undefined],
    ['a number', 1733011200000],
    ['an empty value', ''],
    ['a word', 'yesterday'],
    ['a date with no time', '2026-12-01'],
    ['a time with no zone', '2026-12-01T00:00:00'],
    ['a time with an offset', '2026-12-01T00:00:00+01:00'],
    ['an impossible date', '2026-13-45T00:00:00Z'],
    ['a time in the future', '2026-12-10T12:00:01Z'],
  ])('refuses %s', (_name, value) => {
    expect(() => parseCutoff(value, now)).toThrow('INVALID_DATE');
  });
});

/**
 * D-24: a saved copy stays until a person deletes it. These scans fail when a new code path can
 * delete a copy, so that its author must check it against the decision before adding it here.
 */
describe('the paths that delete a saved copy', () => {
  it('deletes rows directly only in the admin delete and the encryption purge', () => {
    expect(
      filesMatching(/pageContentBackup\s*\.\s*delete|DELETE\s+FROM\s+"PageContentBackup"/i)
    ).toEqual([
      // After an owner turns encryption off and the grace period ends, the ciphertext copies
      // cannot be read by anyone, so they go with the workspace keys (LD-32.1)
      'modules/encryption/encryption.service.ts',
      // An admin deletes one copy that does not convert in the upgrade to content format 2
      'modules/encryption/upgrade-finish.service.ts',
      // An owner or admin deletes copies older than a date they give
      'modules/pages/saved-copy-admin.service.ts',
    ]);
  });

  it('removes copies with their page only where a page or a workspace is deleted', () => {
    expect(filesMatching(/\b(page|organization)\s*\.\s*delete(Many)?\s*\(/)).toEqual([
      // A demo instance starts again from nothing: every workspace goes
      'modules/demo/demo-reseed.service.ts',
      // A member deletes a page from the trash
      'modules/pages/pages.service.ts',
      // A page in the trash is deleted after the trash period
      'modules/pages/trash-cleanup.service.ts',
    ]);
  });
});
