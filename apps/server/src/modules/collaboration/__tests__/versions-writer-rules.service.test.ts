// Versions of a SYNCED page: the server writes no body under a live document (LD-32.1)
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, flush } = vi.hoisted(() => ({
  flush: vi.fn(),
  mockPrisma: {
    pageVersion: { create: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
    page: { findFirst: vi.fn(), update: vi.fn(), updateManyAndReturn: vi.fn() },
    pagePermission: { findFirst: vi.fn(async () => null) },
    organizationMember: { findUnique: vi.fn(async () => ({ role: 'MEMBER' })) },
    organization: { findUnique: vi.fn(async () => ({ isEncrypted: false })) },
    $transaction: vi.fn((work: (tx: unknown) => unknown): unknown => work(mockPrisma)),
    $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
  },
}));

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../hocuspocus.js', () => ({ flushLoadedDocument: flush }));

import * as versionsService from '../versions.service.js';

const stored = Buffer.from([1, 2, 3]);
const synced = {
  id: 'page-1',
  organizationId: 'org-1',
  title: 'Plan',
  type: 'document',
  htmlContent: '<p>Copy</p>',
  yjsState: stored,
  syncState: 'SYNCED',
  yjsLineage: 'L1',
  trashedAt: null,
  contentRevision: 3,
  createdById: 'u-1',
  createdAt: new Date(),
  updatedAt: new Date(),
};
const version = {
  id: 'v-1',
  pageId: 'page-1',
  version: 1,
  title: 'Old',
  htmlContent: '<p>Old</p>',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.page.findFirst.mockResolvedValue(synced);
  mockPrisma.pageVersion.findFirst.mockResolvedValue(version);
  mockPrisma.pageVersion.count.mockResolvedValue(1);
  mockPrisma.pageVersion.create.mockImplementation(async ({ data }: { data: object }) => data);
});

describe('createVersion', () => {
  it('stores the open document first, then copies the state and the copy of the text', async () => {
    const order: string[] = [];
    flush.mockImplementation(async () => order.push('flush'));
    mockPrisma.page.findFirst.mockImplementation(async () => {
      order.push('read');
      return synced;
    });

    await versionsService.createVersion('org-1', 'page-1', 'u-1');

    // One read to find the page, and a second after the flush for the stored state
    expect(order).toEqual(['read', 'flush', 'read']);
    expect(flush).toHaveBeenCalledWith({
      organizationId: 'org-1',
      pageId: 'page-1',
      lineage: 'L1',
      userId: 'u-1',
    });
    expect(mockPrisma.pageVersion.create.mock.calls[0]![0].data).toMatchObject({
      htmlContent: '<p>Copy</p>',
      yjsState: stored,
    });
  });

  it('makes no version when the open document cannot be stored', async () => {
    flush.mockRejectedValue(new Error('PAGE_FLUSH_FAILED'));

    await expect(versionsService.createVersion('org-1', 'page-1', 'u-1')).rejects.toThrow(
      'PAGE_FLUSH_FAILED'
    );
    expect(mockPrisma.pageVersion.create).not.toHaveBeenCalled();
  });

  it.each(['LEGACY', 'NEEDS_CHOICE'])('does not flush a %s page', async (syncState) => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...synced, syncState, yjsLineage: null });

    await versionsService.createVersion('org-1', 'page-1', 'u-1');

    expect(flush).not.toHaveBeenCalled();
  });
});

describe('restoreVersion', () => {
  const restore = (input: object = { expectedRevision: 3 }) =>
    versionsService.restoreVersion('org-1', 'page-1', 'v-1', 'u-1', input);

  it.each([
    ['a version with saved text', version, { expectedRevision: 3 }],
    ['a version with no saved text', { ...version, htmlContent: null }, { expectedRevision: 3 }],
    ['text from the browser', { ...version, htmlContent: null }, { htmlContent: '<p>x</p>' }],
    ['no revision', version, {}],
  ])('is refused for a SYNCED page, whatever it is: %s', async (_name, found, input) => {
    mockPrisma.pageVersion.findFirst.mockResolvedValue(found);

    await expect(restore(input)).rejects.toThrow('RESTORE_SYNCED');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.page.update).not.toHaveBeenCalled();
    expect(mockPrisma.pageVersion.create).not.toHaveBeenCalled();
  });

  it('is refused for a canvas that is SYNCED too', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...synced, type: 'canvas' });

    await expect(restore()).rejects.toThrow('RESTORE_SYNCED');
  });

  it('writes only while the page is not SYNCED, and says so when it became SYNCED meanwhile', async () => {
    // Read as LEGACY, then adopted: the write finds no row
    mockPrisma.page.findFirst
      .mockResolvedValueOnce({ ...synced, syncState: 'LEGACY', yjsLineage: null })
      .mockResolvedValueOnce(synced);
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([]);
    mockPrisma.$transaction.mockImplementation((work: (tx: unknown) => unknown) =>
      work(mockPrisma)
    );

    await expect(restore()).rejects.toThrow('RESTORE_SYNCED');
    expect(mockPrisma.page.updateManyAndReturn.mock.calls[0]![0].where).toMatchObject({
      syncState: { not: 'SYNCED' },
    });
    expect(mockPrisma.pageVersion.create).not.toHaveBeenCalled();
  });

  it('still behaves as for a LEGACY page when the page waits for a choice', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({
      ...synced,
      syncState: 'NEEDS_CHOICE',
      yjsLineage: null,
    });
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([synced]);
    mockPrisma.page.update.mockResolvedValue(synced);
    mockPrisma.$transaction.mockImplementation((work: (tx: unknown) => unknown) =>
      work(mockPrisma)
    );

    await restore();

    expect(mockPrisma.page.update).toHaveBeenCalled();
  });
});
