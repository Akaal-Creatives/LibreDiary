// The rules for each state of a page, for a writer that is not the Yjs sync (LD-32.1)
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, mockPage, flush } = vi.hoisted(() => {
  const page = {
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    updateManyAndReturn: vi.fn(),
    aggregate: vi.fn(),
  };
  const backup = { findUnique: vi.fn(), count: vi.fn(), upsert: vi.fn() };
  const organization = { findUnique: vi.fn() };
  const tx = { $queryRaw: vi.fn(), page, pageContentBackup: backup, organization };
  const mockPrisma = {
    page,
    pageContentBackup: backup,
    organization,
    pagePermission: { findFirst: vi.fn(async () => null) },
    organizationMember: { findUnique: vi.fn(async () => ({ role: 'MEMBER' })) },
    $transaction: vi.fn(),
    tx,
  };
  const mockPage = {
    id: 'page-1',
    organizationId: 'org-1',
    parentId: null,
    position: 0,
    title: 'Plan',
    icon: null,
    coverUrl: null,
    yjsState: null,
    htmlContent: '<p>Copy</p>',
    plainContent: 'Copy',
    htmlFromYjs: false,
    contentRevision: 4,
    syncState: 'SYNCED',
    yjsLineage: 'L1',
    isPublic: false,
    publicSlug: null,
    trashedAt: null,
    type: 'document',
    createdById: 'u-1',
    updatedById: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  return { mockPrisma, mockPage, flush: vi.fn() };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../collaboration/hocuspocus.js', () => ({ flushLoadedDocument: flush }));

import * as pagesService from '../pages.service.js';
import { env } from '../../../config/index.js';

const SEALED = Buffer.from('\x01'.repeat(40)).toString('base64');
const { tx } = mockPrisma;
const update = (input: object) => pagesService.updatePage('org-1', 'page-1', 'u-1', input);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.page.findFirst.mockResolvedValue(mockPage);
  mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: false });
  mockPrisma.$transaction.mockImplementation(async (work: (t: typeof tx) => unknown) => work(tx));
  tx.$queryRaw.mockResolvedValue([{ id: 'page-1' }]);
  mockPrisma.pageContentBackup.findUnique.mockResolvedValue(null);
  mockPrisma.pageContentBackup.count.mockResolvedValue(0);
});

describe('a derived save of a SYNCED page', () => {
  const derived = { htmlContent: '<p>New copy</p>', derived: true as const, yjsLineage: 'L1' };

  it('stores the copy for this lineage, with no revision check and no new revision', async () => {
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([{ ...mockPage, htmlContent: 'x' }]);

    await update(derived);

    const { where, data } = mockPrisma.page.updateManyAndReturn.mock.calls[0]![0];
    expect(where).toEqual({
      id: 'page-1',
      organizationId: 'org-1',
      syncState: 'SYNCED',
      yjsLineage: 'L1',
    });
    expect(data).toMatchObject({ htmlContent: '<p>New copy</p>', updatedById: 'u-1' });
    expect(data).not.toHaveProperty('contentRevision');
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });

  it('is refused when the page left SYNCED or took another lineage by then', async () => {
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([]);

    await expect(update(derived)).rejects.toThrow('PAGE_NOT_SYNCED');
  });

  it('is refused with another lineage, and writes nothing', async () => {
    await expect(update({ ...derived, yjsLineage: 'L0' })).rejects.toThrow('PAGE_NOT_SYNCED');
    expect(mockPrisma.page.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('refuses text that is not in the form of an encrypted workspace', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });

    await expect(update(derived)).rejects.toThrow('CONTENT_NOT_ENCRYPTED');
    expect(mockPrisma.page.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('refuses text with the form of an encrypted workspace in a plain one', async () => {
    await expect(update({ ...derived, htmlContent: SEALED })).rejects.toThrow(
      'CONTENT_FORM_MISMATCH'
    );
  });
});

describe('a derived save of a page that is not SYNCED', () => {
  const legacy = { ...mockPage, syncState: 'LEGACY', yjsLineage: null };
  const derived = { htmlContent: '<p>x</p>', derived: true as const, yjsLineage: 'L1' };

  beforeEach(() => mockPrisma.page.findFirst.mockResolvedValue(legacy));

  it.each([
    ['a matching revision', { expectedRevision: 4 }, 'PAGE_NOT_SYNCED'],
    ['a stale revision', { expectedRevision: 3 }, 'CONTENT_CHANGED'],
    ['no revision over text', {}, 'REVISION_REQUIRED'],
  ])('answers by the order of checks with %s', async (_name, extra, message) => {
    await expect(update({ ...derived, ...extra })).rejects.toThrow(message);
    expect(mockPrisma.page.updateManyAndReturn).not.toHaveBeenCalled();
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });
});

describe('a save of the body, not derived, of a SYNCED page', () => {
  it('stores nothing in the page and keeps the text as a pending incoming copy', async () => {
    const result = await update({ htmlContent: '<p>From outside</p>', expectedRevision: 4 });

    expect(result).toMatchObject({ id: 'page-1', storedAsIncomingCopy: true });
    expect(mockPrisma.page.updateManyAndReturn).not.toHaveBeenCalled();
    expect(mockPrisma.page.update).not.toHaveBeenCalled();
    const { where, create, update: again } = mockPrisma.pageContentBackup.upsert.mock.calls[0]![0];
    expect(where).toEqual({
      pageId_kind_contentHash: {
        pageId: 'page-1',
        kind: 'INCOMING_HTML',
        contentHash: hash('<p>From outside</p>'),
      },
    });
    expect(create).toMatchObject({
      organizationId: 'org-1',
      pageId: 'page-1',
      kind: 'INCOMING_HTML',
      reason: 'EXTERNAL_WRITE',
      payloadFormat: 'HTML_PLAIN',
      pending: true,
      createdById: 'u-1',
    });
    expect(Buffer.from(create.payload).toString()).toBe('<p>From outside</p>');
    expect(again).toEqual({
      pending: true,
      reason: 'EXTERNAL_WRITE',
      claimedById: null,
      claimedAt: null,
    });
  });

  it('applies none of the other fields of the request', async () => {
    await update({ htmlContent: '<p>x</p>', expectedRevision: 4, title: 'New title' });

    expect(mockPrisma.page.update).not.toHaveBeenCalled();
    expect(mockPrisma.page.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('keeps an encrypted text as an envelope copy', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });

    await update({ htmlContent: SEALED, expectedRevision: 4 });

    expect(mockPrisma.pageContentBackup.upsert.mock.calls[0]![0].create.payloadFormat).toBe(
      'HTML_ENVELOPE'
    );
  });

  it.each([
    ['a stale revision', { expectedRevision: 3 }, 'CONTENT_CHANGED'],
    ['no revision over text', {}, 'REVISION_REQUIRED'],
    ['a conversion', { expectedRevision: 4, fromYjs: true as const }, 'CONTENT_CHANGED'],
  ])('is refused with %s, and stores nothing', async (_name, extra, message) => {
    await expect(update({ htmlContent: '<p>x</p>', ...extra })).rejects.toThrow(message);
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });

  it('is accepted with no revision over an empty copy of an empty page', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...mockPage, htmlContent: '<p></p>' });

    await expect(update({ htmlContent: '<p>x</p>' })).resolves.toMatchObject({
      storedAsIncomingCopy: true,
    });
  });

  it('is refused text that is not an envelope in an encrypted workspace', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true, keyEpoch: 1 });

    await expect(update({ htmlContent: '<p>Plain</p>', expectedRevision: 4 })).rejects.toThrow(
      'CONTENT_NOT_ENCRYPTED'
    );
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });

  it('is refused a text over the size limit, and stores nothing', async () => {
    const big = 'x'.repeat(env.INCOMING_COPY_MAX_BYTES + 1);

    await expect(update({ htmlContent: big, expectedRevision: 4 })).rejects.toThrow(
      'INCOMING_COPY_TOO_LARGE'
    );
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('is refused when too many copies wait for the page', async () => {
    mockPrisma.pageContentBackup.count.mockResolvedValue(env.INCOMING_COPY_MAX_PENDING);

    await expect(update({ htmlContent: '<p>x</p>', expectedRevision: 4 })).rejects.toThrow(
      'TOO_MANY_INCOMING_COPIES'
    );
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });

  it('answers a repeat of a pending copy as stored, at the limit too', async () => {
    mockPrisma.pageContentBackup.count.mockResolvedValue(env.INCOMING_COPY_MAX_PENDING);
    mockPrisma.pageContentBackup.findUnique.mockResolvedValue({ pending: true });

    await expect(update({ htmlContent: '<p>x</p>', expectedRevision: 4 })).resolves.toMatchObject({
      storedAsIncomingCopy: true,
    });
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });

  it('locks the row only at the revision that was checked', async () => {
    await update({ htmlContent: '<p>x</p>', expectedRevision: 4 });

    const [strings, ...values] = tx.$queryRaw.mock.calls[0]!;
    expect(strings.join('?')).toContain('"contentRevision" = ?');
    expect(values).toContain(4);
  });

  it('is refused when the page is no longer SYNCED inside the transaction', async () => {
    tx.$queryRaw.mockResolvedValue([]);

    await expect(update({ htmlContent: '<p>x</p>', expectedRevision: 4 })).rejects.toThrow(
      'CONTENT_CHANGED'
    );
    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
  });
});

describe('a body save of a LEGACY page', () => {
  it('with no revision cannot replace the body of a page that became SYNCED meanwhile', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({
      ...mockPage,
      syncState: 'LEGACY',
      htmlContent: '',
    });
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([]);

    await expect(update({ htmlContent: '<p>x</p>' })).rejects.toThrow('REVISION_REQUIRED');
    expect(mockPrisma.page.updateManyAndReturn.mock.calls[0]![0].where).toMatchObject({
      syncState: { not: 'SYNCED' },
    });
  });

  it('keeps the old behaviour: it is stored with the revision, and never as an incoming copy', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...mockPage, syncState: 'LEGACY' });
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([mockPage]);

    await update({ htmlContent: '<p>x</p>', expectedRevision: 4 });

    expect(mockPrisma.pageContentBackup.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.page.updateManyAndReturn.mock.calls[0]![0].data).toMatchObject({
      contentRevision: { increment: 1 },
    });
  });
});

describe('duplicatePage', () => {
  beforeEach(() => {
    mockPrisma.page.aggregate.mockResolvedValue({ _max: { position: 0 } });
    mockPrisma.page.create.mockImplementation(async ({ data }: { data: object }) => data);
  });
  const duplicate = () => pagesService.duplicatePage('org-1', 'page-1', 'u-1');

  it('gives a copy of a SYNCED page its own lineage, after the open document is stored', async () => {
    await duplicate();

    expect(flush).toHaveBeenCalledWith({
      organizationId: 'org-1',
      pageId: 'page-1',
      lineage: 'L1',
      userId: 'u-1',
    });
    const { data } = mockPrisma.page.create.mock.calls[0]![0];
    expect(data.syncState).toBe('SYNCED');
    expect(data.yjsLineage).toEqual(expect.any(String));
    expect(data.yjsLineage).not.toBe('L1');
  });

  it('keeps a page that waits for a choice in that state, with no lineage', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({
      ...mockPage,
      syncState: 'NEEDS_CHOICE',
      yjsLineage: null,
    });

    await duplicate();

    const { data } = mockPrisma.page.create.mock.calls[0]![0];
    expect(data).toMatchObject({ syncState: 'NEEDS_CHOICE', htmlContent: '<p>Copy</p>' });
    expect(data.yjsLineage ?? null).toBeNull();
    expect(flush).not.toHaveBeenCalled();
  });

  it('makes a LEGACY page into a LEGACY copy with no lineage', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({
      ...mockPage,
      syncState: 'LEGACY',
      yjsLineage: null,
    });

    await duplicate();

    const { data } = mockPrisma.page.create.mock.calls[0]![0];
    expect(data.syncState ?? 'LEGACY').toBe('LEGACY');
    expect(data.yjsLineage ?? null).toBeNull();
    expect(flush).not.toHaveBeenCalled();
  });

  it('stops when the open document cannot be stored', async () => {
    flush.mockRejectedValue(new Error('PAGE_FLUSH_FAILED'));

    await expect(duplicate()).rejects.toThrow('PAGE_FLUSH_FAILED');
    expect(mockPrisma.page.create).not.toHaveBeenCalled();
  });
});
