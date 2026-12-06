import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Y from 'yjs';

const { mockPrisma, mockFiles } = vi.hoisted(() => {
  const mockPrisma = {
    organization: { findUnique: vi.fn() },
    template: { create: vi.fn() },
    idempotencyKey: { create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  };
  const mockFiles = { uploadFile: vi.fn(), deleteFile: vi.fn() };
  return { mockPrisma, mockFiles };
});

vi.mock('../../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../../files/files.service.js', () => mockFiles);
vi.mock('../../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../../../lib/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

import { Prisma } from '../../../../generated/prisma/client.js';
import {
  importNotionTemplates,
  NotionImportError,
  pageNameFromPath,
} from '../notion-import.service.js';
import { ZipImportError } from '../zip-reader.js';
import { fixtureZip, zipOf } from './helpers.js';

const KEY = 'import-key-0001';

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002',
    clientVersion: 'x',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: false });
  mockPrisma.idempotencyKey.create.mockResolvedValue({});
  mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.idempotencyKey.update.mockResolvedValue({});
  mockPrisma.$transaction.mockImplementation((fn: (tx: typeof mockPrisma) => unknown) =>
    fn(mockPrisma)
  );
  let n = 0;
  mockPrisma.template.create.mockImplementation(({ data }: { data: { name: string } }) =>
    Promise.resolve({ id: `tpl-${++n}`, name: data.name })
  );
  mockFiles.uploadFile.mockImplementation((_o: string, _u: string, d: { originalName: string }) =>
    Promise.resolve({ id: `file-${d.originalName}`, url: `/uploads/org-1/${d.originalName}` })
  );
  mockFiles.deleteFile.mockResolvedValue(undefined);
});

function yjsText(state: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc.getXmlFragment('default').toString();
}

describe('importNotionTemplates', () => {
  it('creates one template per top-level page, with uploads and a CSV table', async () => {
    const result = await importNotionTemplates('org-1', 'user-1', fixtureZip('markdown'), KEY);

    expect(result.status).toBe(201);
    expect(result.body.templates).toEqual([{ id: 'tpl-1', name: 'Weekly Plan' }]);
    expect(result.body.summary).toEqual({
      pages: 1,
      images: 1,
      tables: 1,
      skipped: { 'sub-page': 1 },
    });

    expect(mockFiles.uploadFile).toHaveBeenCalledTimes(1);
    expect(mockFiles.uploadFile.mock.calls[0]![2]).toMatchObject({
      originalName: 'board.png',
      mimeType: 'image/png',
    });

    const data = mockPrisma.template.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({
      organizationId: 'org-1',
      createdById: 'user-1',
      category: 'Other',
    });
    // A template holds no page state: a page made from it is LEGACY
    expect(data).not.toHaveProperty('syncState');
    expect(data).not.toHaveProperty('yjsLineage');
    const xml = yjsText(data.yjsState);
    expect(xml).toContain('<image alt="Team board" src="/uploads/org-1/board.png">');
    // The _all.csv variant wins: it holds the third row.
    expect(xml).toContain('Archive "old" docs');

    // The stored response is written in the same transaction as the templates.
    expect(mockPrisma.idempotencyKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'succeeded', responseStatus: 201 }),
      })
    );
  });

  it('imports an HTML export', async () => {
    const result = await importNotionTemplates('org-1', 'user-1', fixtureZip('html'), KEY);
    expect(result.body.templates[0]!.name).toBe('Meeting Notes');
    expect(result.body.summary.images).toBe(1);
  });

  it('replays a finished import without uploading or creating anything', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(uniqueViolation());
    const zip = fixtureZip('markdown');
    const { hashRequest } = await import('../../../../utils/idempotency.js');
    const stored = { templates: [{ id: 'tpl-9', name: 'Weekly Plan' }], summary: {} };
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: hashRequest(zip),
      status: 'succeeded',
      responseStatus: 201,
      responseBody: stored,
    });

    const result = await importNotionTemplates('org-1', 'user-1', zip, KEY);
    expect(result).toEqual({ status: 201, body: stored });
    expect(mockFiles.uploadFile).not.toHaveBeenCalled();
    expect(mockPrisma.template.create).not.toHaveBeenCalled();
  });

  it('refuses the same key with a different file', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(uniqueViolation());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: 'other',
      status: 'succeeded',
    });
    await expect(
      importNotionTemplates('org-1', 'user-1', fixtureZip('markdown'), KEY)
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('refuses a second run while the first is still in progress', async () => {
    const zip = fixtureZip('markdown');
    const { hashRequest } = await import('../../../../utils/idempotency.js');
    mockPrisma.idempotencyKey.create.mockRejectedValue(uniqueViolation());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: hashRequest(zip),
      status: 'in_progress',
    });
    mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 0 });
    await expect(importNotionTemplates('org-1', 'user-1', zip, KEY)).rejects.toMatchObject({
      code: 'IMPORT_IN_PROGRESS',
    });
    expect(mockFiles.uploadFile).not.toHaveBeenCalled();
  });

  it('refuses an end-to-end encrypted workspace before reading the zip', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true });
    await expect(
      importNotionTemplates('org-1', 'user-1', fixtureZip('markdown'), KEY)
    ).rejects.toBeInstanceOf(NotionImportError);
    expect(mockPrisma.idempotencyKey.create).not.toHaveBeenCalled();
  });

  it('refuses a zip with no pages and frees the key for a retry', async () => {
    await expect(
      importNotionTemplates('org-1', 'user-1', zipOf({ 'notes.txt': 'hello' }), KEY)
    ).rejects.toMatchObject({ code: 'NO_PAGES' });
    expect(mockPrisma.idempotencyKey.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'failed' } })
    );
  });

  it('refuses a malicious zip with a clean error and frees the key', async () => {
    const evil = zipOf({ 'Page.md': '# x', '../escape.md': 'x' });
    await expect(importNotionTemplates('org-1', 'user-1', evil, KEY)).rejects.toBeInstanceOf(
      ZipImportError
    );
    expect(mockPrisma.idempotencyKey.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'failed' } })
    );
  });

  it('deletes uploaded images when creating the templates fails', async () => {
    mockPrisma.$transaction.mockRejectedValue(new Error('db down'));
    await expect(
      importNotionTemplates('org-1', 'user-1', fixtureZip('markdown'), KEY)
    ).rejects.toThrow('db down');
    expect(mockFiles.deleteFile).toHaveBeenCalledWith(
      'org-1',
      'file-board.png',
      expect.any(String)
    );
  });
});

describe('page size limit', () => {
  it('leaves out a page over 5 MB and says so', async () => {
    const zip = zipOf({ 'Big.md': 'x'.repeat(5 * 1024 * 1024 + 1), 'Small.md': '# Small' });
    const result = await importNotionTemplates('org-1', 'user-1', zip, KEY);
    expect(result.body.templates.map((t) => t.name)).toEqual(['Small']);
    expect(result.body.summary.skipped).toEqual({ 'page over 5 MB': 1 });
  });
});

describe('pageNameFromPath', () => {
  it('drops the Notion id and extension', () => {
    expect(pageNameFromPath('Weekly Plan 8f3c2a1b4d5e6f708192a3b4c5d6e7f8.md')).toBe('Weekly Plan');
    expect(pageNameFromPath('Folder/Notes.html')).toBe('Notes');
    expect(pageNameFromPath('Plan 2027.md')).toBe('Plan 2027');
  });
});
