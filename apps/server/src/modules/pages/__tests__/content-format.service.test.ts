// A workspace with content format 2: the server cannot read its Yjs states. Each path that
// touches one carries the bytes and their format along, or refuses
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Y from 'yjs';

const { mockPrisma, readers } = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(async () => [] as unknown[]),
    count: vi.fn(async () => 0),
    create: vi.fn(async ({ data }: { data: object }) => data),
    update: vi.fn(),
    updateMany: vi.fn(async () => ({ count: 1 })),
    updateManyAndReturn: vi.fn(),
    aggregate: vi.fn(async () => ({ _max: { position: 0 } })),
  });
  const mockPrisma = {
    page: model(),
    pageVersion: model(),
    template: model(),
    organization: model(),
    organizationMember: model(),
    encryptionChangeRequest: model(),
    pageContentBackup: model(),
    idempotencyKey: model(),
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { mockPrisma, readers: [] as string[] };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../permissions/permissions.service.js', () => ({
  assertCanChange: vi.fn(),
  checkPageAccess: vi.fn(async () => ({ hasAccess: true })),
}));
vi.mock('../../collaboration/hocuspocus.js', () => ({ flushLoadedDocument: vi.fn() }));
vi.mock('../../search/meilisearch.service.js', () => ({
  indexPage: vi.fn(async () => undefined),
  bulkIndex: vi.fn(async () => undefined),
  removeOrganizationsFromIndex: vi.fn(async () => undefined),
  INDEX_REMOVAL_TIMEOUT_MS: 1000,
}));
vi.mock('../../../utils/idempotency.js', () => ({
  claimIdempotencyKey: vi.fn(async () => ({ outcome: 'claimed' })),
  hashRequest: vi.fn(() => 'hash'),
  markIdempotencySucceeded: vi.fn(),
  releaseIdempotencyKey: vi.fn(async () => undefined),
}));
/** Notes each use of a function that opens or reads a Yjs state. */
vi.mock('../../collaboration/yjs-encrypt.js', () => ({
  isEncryptedYjsState: () => (readers.push('isEncrypted'), false),
  decryptYjsState: () => (readers.push('decrypt'), Buffer.alloc(0)),
  encryptYjsState: () => (readers.push('encrypt'), Buffer.alloc(0)),
}));
vi.mock('../../../utils/yjs-to-text.js', () => ({
  yjsDocHasContent: () => (readers.push('hasContent'), false),
  yjsDocToText: () => (readers.push('docToText'), ''),
  yjsStateToText: () => (readers.push('stateToText'), 'READ'),
}));

import { env } from '../../../config/index.js';
import * as pages from '../pages.service.js';
import * as adoption from '../adoption.service.js';
import { readSavedCopy } from '../saved-copy.service.js';
import * as versions from '../../collaboration/versions.service.js';
import * as templates from '../../templates/templates.service.js';
import * as encryption from '../../encryption/encryption.service.js';
import { triggerReindex } from '../../search/search-admin.service.js';
import { bulkIndex } from '../../search/meilisearch.service.js';

const REFUSED = 'CONTENT_FORMAT_NOT_SUPPORTED';
const ENVELOPE = new Uint8Array([9, 8, 7, 6]);
const SEALED = 'AXNlYWxlZC1ib2R5LW9mLXRoZS1wYWdlLWluLWJhc2U2NA==';
const page = {
  id: 'page-1',
  organizationId: 'org-1',
  parentId: null,
  title: 'Page',
  type: 'document',
  htmlContent: SEALED as string | null,
  plainContent: null,
  yjsState: ENVELOPE as Uint8Array | null,
  yjsFormat: 2,
  syncState: 'SYNCED',
  yjsLineage: 'L1' as string | null,
  trashedAt: null,
  contentRevision: 3,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
/** A page that the upgrade of the workspace has not reached. */
const unconverted = { ...page, yjsFormat: 1, syncState: 'LEGACY', yjsLineage: null };
const version = { id: 'v-1', pageId: 'page-1', version: 1, title: 'V', createdAt: new Date(0) };
const envelopeVersion = { ...version, htmlContent: null, yjsState: ENVELOPE, yjsFormat: 2 };
const base64 = Buffer.from(ENVELOPE).toString('base64');
const inFormat = (contentFormat: number) =>
  mockPrisma.organization.findUnique.mockResolvedValue({ isEncrypted: true, contentFormat });

beforeEach(() => {
  vi.clearAllMocks();
  readers.length = 0;
  env.LIVE_ADOPTION_ENABLED = true;
  inFormat(2);
  mockPrisma.page.findFirst.mockResolvedValue(page);
  mockPrisma.$transaction.mockImplementation(async (run: (tx: unknown) => unknown) =>
    run(mockPrisma)
  );
});

describe('the state of a page', () => {
  const read = () => pages.getUnconvertedState('org-1', 'page-1', 'u-1');

  it('sends the envelope document as it is stored, and names the format', async () => {
    await expect(read()).resolves.toEqual({ state: base64, contentRevision: 3, yjsFormat: 2 });
    expect(readers).toEqual([]);
  });

  it('refuses a state of format 1 in a format 2 workspace', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...unconverted, htmlContent: null });
    await expect(read()).rejects.toThrow(REFUSED);
    expect(readers).toEqual([]);
  });

  it('says that there is none for a page with no state', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({ ...page, htmlContent: null, yjsState: null });
    await expect(read()).rejects.toThrow('PAGE_STATE_NOT_FOUND');
  });

  it('copies the bytes and the format to a duplicate, with a history of its own', async () => {
    const copy = await pages.duplicatePage('org-1', 'page-1', 'u-1');
    expect(copy).toMatchObject({ yjsState: ENVELOPE, yjsFormat: 2, syncState: 'SYNCED' });
    expect(copy.yjsLineage).not.toBe('L1');
    expect(readers).toEqual([]);
  });

  it('counts an envelope document as content, without a look into it', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({
      ...page,
      syncState: 'LEGACY',
      htmlContent: null,
    });
    await expect(
      pages.updatePage('org-1', 'page-1', 'u-1', { htmlContent: SEALED })
    ).rejects.toThrow('REVISION_REQUIRED');
    expect(readers).toEqual([]);
  });
});

describe('versions', () => {
  it('copies the bytes and the format to a new version', async () => {
    await expect(versions.createVersion('org-1', 'page-1', 'u-1')).resolves.toMatchObject({
      yjsState: ENVELOPE,
      yjsFormat: 2,
    });
  });

  it('sends the envelope document of a version, and names the format', async () => {
    mockPrisma.pageVersion.findFirst.mockResolvedValue(envelopeVersion);
    await expect(versions.getVersionState('org-1', 'page-1', 'v-1', 'u-1')).resolves.toEqual({
      state: base64,
      yjsFormat: 2,
    });
    expect(readers).toEqual([]);
  });

  it('refuses the readable state of a version from before', async () => {
    mockPrisma.pageVersion.findFirst.mockResolvedValue({ ...envelopeVersion, yjsFormat: 1 });
    await expect(versions.getVersionState('org-1', 'page-1', 'v-1', 'u-1')).rejects.toThrow(
      REFUSED
    );
    expect(readers).toEqual([]);
  });

  it.each([1, 2])('refuses a comparison (workspace format %i)', async (contentFormat) => {
    inFormat(contentFormat);
    mockPrisma.pageVersion.findFirst.mockResolvedValue(envelopeVersion);
    await expect(versions.diffVersions('org-1', 'page-1', 'v-1', 'current')).rejects.toThrow(
      REFUSED
    );
    expect(readers).toEqual([]);
  });

  it('keeps the bytes and the format of the page that a restore replaces', async () => {
    const legacy = { ...page, syncState: 'LEGACY', yjsLineage: null };
    mockPrisma.page.findFirst.mockResolvedValue(legacy);
    mockPrisma.page.updateManyAndReturn.mockResolvedValue([legacy]);
    mockPrisma.page.update.mockResolvedValue(legacy);
    mockPrisma.pageVersion.findFirst.mockResolvedValue({ ...envelopeVersion, htmlContent: SEALED });
    await versions.restoreVersion('org-1', 'page-1', 'v-1', 'u-1', { expectedRevision: 3 });
    expect(mockPrisma.pageVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ yjsState: ENVELOPE, yjsFormat: 2 }),
    });
    expect(readers).toEqual([]);
  });
});

describe('templates', () => {
  const template = {
    id: 't-1',
    name: 'T',
    icon: null,
    htmlContent: null,
    yjsState: ENVELOPE as Uint8Array | null,
    yjsFormat: 2,
  };
  const use = () => templates.createPageFromTemplate('org-1', 'u-1', 't-1');

  it('carry the bytes and the format, from a page and to a page', async () => {
    await expect(templates.createTemplateFromPage('org-1', 'u-1', 'page-1')).resolves.toMatchObject(
      { yjsState: ENVELOPE, yjsFormat: 2 }
    );
    mockPrisma.template.findFirst.mockResolvedValue(template);
    await expect(use()).resolves.toMatchObject({ yjsState: ENVELOPE, yjsFormat: 2 });
  });

  it.each([
    ['a readable template in a format 2 workspace', 1, 2],
    ['a template with an envelope document in a format 1 workspace', 2, 1],
  ])('refuse %s', async (_label, yjsFormat, contentFormat) => {
    inFormat(contentFormat);
    mockPrisma.template.findFirst.mockResolvedValue({ ...template, yjsFormat });
    await expect(use()).rejects.toThrow(REFUSED);
    expect(mockPrisma.page.create).not.toHaveBeenCalled();
  });

  it('give a page with no state from a template with none, in both formats', async () => {
    mockPrisma.template.findFirst.mockResolvedValue({ ...template, yjsState: null, yjsFormat: 1 });
    await expect(use()).resolves.toMatchObject({ yjsState: null });
  });
});

describe('live adoption', () => {
  const input = {
    expectedRevision: 3,
    outcome: 'EQUAL' as const,
    stateDigest: 'none',
    htmlDigest: 'none',
    idempotencyKey: 'key-1',
  };
  const steps: [string, () => Promise<unknown>][] = [
    ['the copies', () => adoption.getContentState('org-1', 'page-1', 'u-1')],
    ['the adoption', () => adoption.adoptPage('org-1', 'page-1', 'u-1', input)],
    ['the wait for a choice', () => adoption.markNeedsChoice('org-1', 'page-1', 'u-1', 3)],
  ];

  it.each(steps)('refuses %s in a format 2 workspace', async (_label, run) => {
    mockPrisma.page.findFirst.mockResolvedValue(unconverted);
    mockPrisma.$queryRaw.mockResolvedValue([unconverted]);
    await expect(run()).rejects.toThrow(REFUSED);
    expect(readers).toEqual([]);
    expect(mockPrisma.page.update).not.toHaveBeenCalled();
  });

  it.each(steps)('refuses %s for a page with an envelope document', async (_label, run) => {
    inFormat(1);
    const row = { ...page, syncState: 'LEGACY', yjsLineage: null };
    mockPrisma.page.findFirst.mockResolvedValue(row);
    mockPrisma.$queryRaw.mockResolvedValue([row]);
    await expect(run()).rejects.toThrow(REFUSED);
    expect(readers).toEqual([]);
  });
});

describe('saved copies', () => {
  const read = (payloadFormat: string) => {
    mockPrisma.pageContentBackup.findFirst.mockResolvedValue({
      id: 'copy-1',
      kind: 'SERVER_YJS',
      reason: 'ADOPTION',
      pending: false,
      createdById: 'u-1',
      payload: ENVELOPE,
      payloadFormat,
    });
    return readSavedCopy('org-1', 'page-1', 'copy-1', 'u-1');
  };

  it.each(['YJS_LDYE', 'YJS_PLAIN'])('refuse a readable state (%s)', async (format) => {
    await expect(read(format)).rejects.toThrow(REFUSED);
    expect(readers).toEqual([]);
  });

  it.each(['YJS_CLIENT_ENCRYPTED', 'HTML_ENVELOPE'])('send a sealed copy (%s)', async (format) => {
    await expect(read(format)).resolves.toEqual({ format, payload: base64 });
  });

  it('send a readable state in a format 1 workspace', async () => {
    inFormat(1);
    await expect(read('YJS_PLAIN')).resolves.toEqual({ format: 'YJS_PLAIN', payload: base64 });
  });
});

describe('the end of encryption', () => {
  const org = { id: 'org-1', isEncrypted: true, contentFormat: 2 };
  const disable = () =>
    encryption.disableWorkspaceEncryption({ organizationId: 'org-1', userId: 'u-1' });

  beforeEach(() => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'OWNER' });
    mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue({ id: 'req-1' });
  });

  it('is refused for a format 2 workspace', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue(org);
    await expect(disable()).rejects.toThrow(REFUSED);
    expect(mockPrisma.organization.update).not.toHaveBeenCalled();
  });

  it('is rolled back when the format changed after the check', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ ...org, contentFormat: 1 });
    mockPrisma.organization.update.mockResolvedValue({ ...org, isEncrypted: false });
    await expect(disable()).rejects.toThrow(REFUSED);
    expect(mockPrisma.encryptionChangeRequest.update).not.toHaveBeenCalled();
  });

  it('gets no code by email, but turning encryption on still does', async () => {
    const request = (type: 'ENABLE' | 'DISABLE') =>
      encryption.createEncryptionChangeRequest({
        organizationId: 'org-1',
        requestedById: 'u-1',
        type,
        verificationCodeHash: 'hash',
        verificationExpiresAt: new Date(),
      });
    await expect(request('DISABLE')).rejects.toThrow(REFUSED);
    expect(mockPrisma.encryptionChangeRequest.create).not.toHaveBeenCalled();
    await expect(request('ENABLE')).resolves.toBeDefined();
  });
});

describe('the search index', () => {
  it('takes no text from an envelope document, whatever the workspace says', async () => {
    const state = Y.encodeStateAsUpdate(new Y.Doc());
    mockPrisma.page.count.mockResolvedValue(2);
    mockPrisma.page.findMany.mockResolvedValueOnce([
      { ...page, id: 'a', htmlContent: null, yjsState: state },
      { ...page, id: 'b', htmlContent: null, yjsState: state, yjsFormat: 1 },
    ]);
    await triggerReindex();
    expect(vi.mocked(bulkIndex).mock.calls[0]?.[0].map((doc) => doc.plainContent)).toEqual([
      '',
      'READ',
    ]);
    expect(readers).toEqual(['stateToText']);
  });
});
