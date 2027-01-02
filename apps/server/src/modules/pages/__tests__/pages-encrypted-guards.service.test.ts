// Page writes and restores in an encrypted workspace (LD-20.1)
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, mockPage, indexPage } = vi.hoisted(() => {
  const now = new Date();
  const mockPage = {
    id: 'page-1',
    organizationId: 'org-1',
    parentId: null,
    position: 0,
    title: 'Plan',
    icon: null,
    coverUrl: null,
    yjsState: null,
    htmlContent: null,
    plainContent: null,
    htmlFromYjs: false,
    contentRevision: 0,
    syncState: 'LEGACY',
    yjsLineage: null,
    isPublic: false,
    publicSlug: null,
    trashedAt: null,
    type: 'document',
    createdById: 'u-1',
    updatedById: null,
    createdAt: now,
    updatedAt: now,
  };
  const mockPrisma = {
    page: {
      findFirst: vi.fn(),
      update: vi.fn(),
      updateManyAndReturn: vi.fn(),
      aggregate: vi.fn(async () => ({ _max: { position: 0 } })),
    },
    organization: { findUnique: vi.fn() },
    pagePermission: { findFirst: vi.fn(async () => null) },
    organizationMember: { findUnique: vi.fn(async () => ({ role: 'MEMBER' })) },
    $transaction: vi.fn((work: (tx: unknown) => unknown): unknown => work(mockPrisma)),
    $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
  };
  return { mockPrisma, mockPage, indexPage: vi.fn(async () => undefined) };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../webhooks/webhook-delivery.service.js', () => ({
  triggerWebhooks: vi.fn(async () => undefined),
}));
vi.mock('../../search/meilisearch.service.js', () => ({
  indexPage,
  removePage: vi.fn(async () => undefined),
}));

import * as pagesService from '../pages.service.js';

/** [version 1][IV 12][ciphertext]: the shortest form that the check accepts, and more */
const ENVELOPE = Buffer.from([1, ...new Array(40).fill(7)]).toString('base64');

const workspace = (isEncrypted: boolean) =>
  mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted, keyEpoch: 1 });

const update = (htmlContent: string | null) =>
  pagesService.updatePage('org-1', 'page-1', 'u-1', { htmlContent, expectedRevision: 0 });

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.page.findFirst.mockResolvedValue(mockPage);
  mockPrisma.page.updateManyAndReturn.mockImplementation(async ({ data }) => [
    { ...mockPage, ...data },
  ]);
  mockPrisma.page.update.mockImplementation(async ({ data }) => ({ ...mockPage, ...data }));
});

describe('updatePage of a page that is not live', () => {
  describe('in an encrypted workspace', () => {
    beforeEach(() => workspace(true));

    it.each([
      ['plain HTML', '<p>Secret</p>'],
      ['plain text', 'Secret'],
      [
        'base64 with an unknown version byte',
        Buffer.from([2, ...new Array(40).fill(7)]).toString('base64'),
      ],
      ['an envelope that is too short', Buffer.from([1, 7, 7, 7]).toString('base64')],
    ])('refuses %s and stores nothing', async (_name, text) => {
      await expect(update(text)).rejects.toThrow('CONTENT_NOT_ENCRYPTED');
      expect(mockPrisma.page.updateManyAndReturn).not.toHaveBeenCalled();
      expect(mockPrisma.page.update).not.toHaveBeenCalled();
    });

    it('stores an envelope and no readable copy', async () => {
      await update(ENVELOPE);

      const { data } = mockPrisma.page.updateManyAndReturn.mock.calls[0]![0];
      expect(data.htmlContent).toBe(ENVELOPE);
      expect(data).not.toHaveProperty('plainContent');
    });

    it.each([
      ['null', null],
      ['empty', ''],
    ])('accepts %s content', async (_name, text) => {
      await expect(update(text)).resolves.toBeDefined();
    });

    it('accepts a change of the title with no content', async () => {
      await pagesService.updatePage('org-1', 'page-1', 'u-1', { title: 'New' });
      expect(mockPrisma.page.update).toHaveBeenCalled();
    });
  });

  describe('in a plain workspace (no change)', () => {
    beforeEach(() => workspace(false));

    it('stores plain HTML and its readable copy', async () => {
      await update('<p>Hello</p>');

      const { data } = mockPrisma.page.updateManyAndReturn.mock.calls[0]![0];
      expect(data.htmlContent).toBe('<p>Hello</p>');
      expect(data.plainContent).toBe('Hello');
    });
  });
});

describe('restorePage', () => {
  beforeEach(() => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...mockPage, trashedAt: new Date() });
  });

  it('does not index a page of an encrypted workspace and clears its readable copy', async () => {
    workspace(true);

    await pagesService.restorePage('org-1', 'page-1', 'u-1');

    expect(indexPage).not.toHaveBeenCalled();
    expect(mockPrisma.page.update.mock.calls[0]![0].data).toMatchObject({ plainContent: null });
  });

  it('indexes a page of a plain workspace (no change)', async () => {
    workspace(false);
    mockPrisma.page.update.mockResolvedValue({ ...mockPage, plainContent: 'Hello' });

    await pagesService.restorePage('org-1', 'page-1', 'u-1');

    expect(indexPage).toHaveBeenCalledWith(expect.objectContaining({ plainContent: 'Hello' }));
    expect(mockPrisma.page.update.mock.calls[0]![0].data).not.toHaveProperty('plainContent');
  });
});
