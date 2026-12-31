import { describe, it, expect } from 'vitest';

/** Every source file of the app, without the tests. */
const sources = import.meta.glob<string>(
  ['../../**/*.{ts,vue}', '!../../**/__tests__/**', '!../../test/**'],
  { eager: true, query: '?raw', import: 'default' }
);

/** Ways to reach the upload of files.service.ts, or the multipart request below it. */
const REACHES_UPLOAD =
  /filesService\s*(?:\?\.|\.)\s*uploadFile|filesService\s*(?:\?\.)?\[|\{[^{}]*\buploadFile\b[^{}]*\}\s*=\s*filesService|\bapi\s*\.\s*upload\b/;

const filesThat = (pattern: RegExp) =>
  Object.entries(sources)
    .filter(([, text]) => pattern.test(text))
    .map(([path]) => path.replace(/^\.\.\/\.\.\//, '').replace(/^\.\.\//, 'services/'))
    .sort();

describe('the one upload path', () => {
  it('reads the sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(200);
  });

  it('is the only code that can send a file', () => {
    expect(filesThat(REACHES_UPLOAD)).toEqual([
      // The request itself
      'services/files.service.ts',
      // Encrypts it where that is necessary
      'services/secure-files.ts',
      // The Notion import, which the server refuses in an encrypted workspace
      'services/templates.service.ts',
    ]);
  });

  it.each([
    'await filesService.uploadFile(orgId, file)',
    'filesService\n  .uploadFile(orgId, file)',
    "filesService['uploadFile'](orgId, file)",
    'const { uploadFile } = filesService;',
    'api.upload(url, form)',
  ])('finds %o', (code) => {
    expect(REACHES_UPLOAD.test(code)).toBe(true);
  });
});
