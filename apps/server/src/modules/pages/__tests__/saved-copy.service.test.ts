// Saved copies for the version history (LD-37.1): who sees a copy, and what a read sends
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, assertCanChange, checkPageAccess } = vi.hoisted(() => ({
  mockPrisma: {
    page: { findFirst: vi.fn() },
    pageContentBackup: { findFirst: vi.fn() },
    organization: { findUnique: vi.fn(async () => ({ contentFormat: 1 })) },
    $queryRaw: vi.fn(),
  },
  assertCanChange: vi.fn(),
  checkPageAccess: vi.fn(),
}));
vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../permissions/permissions.service.js', () => ({ assertCanChange, checkPageAccess }));

import { isVisibleTo, listSavedCopies, readSavedCopy } from '../saved-copy.service.js';
import { encryptYjsState } from '../../collaboration/yjs-encrypt.js';

const ME = 'user-1';
const row = (fields: Record<string, unknown> = {}) => ({
  id: 'copy-1',
  pageId: 'page-1',
  organizationId: 'org-1',
  kind: 'SERVER_HTML',
  reason: 'ADOPTION',
  payloadFormat: 'HTML_PLAIN',
  payload: new Uint8Array(Buffer.from('<p>old</p>')),
  pending: false,
  createdById: 'user-2',
  ...fields,
});
const read = () => readSavedCopy('org-1', 'page-1', 'copy-1', ME);

describe('saved copies', () => {
  beforeEach(() => {
    mockPrisma.page.findFirst.mockReset().mockResolvedValue({ trashedAt: null });
    mockPrisma.pageContentBackup.findFirst.mockReset().mockResolvedValue(row());
    mockPrisma.$queryRaw.mockReset().mockResolvedValue([]);
    checkPageAccess.mockReset().mockResolvedValue({ hasAccess: true });
    assertCanChange.mockReset();
  });

  describe('isVisibleTo', () => {
    it.each([
      ['a server copy of another member', row(), true],
      ['a settled incoming copy', row({ kind: 'INCOMING_HTML', reason: 'EXTERNAL_WRITE' }), true],
      ['a pending incoming copy', row({ kind: 'INCOMING_HTML', pending: true }), false],
      [
        'the copy before a restore by another member',
        row({ kind: 'DEVICE_COPY', reason: 'RESTORE' }),
        true,
      ],
      [
        'a held copy of another member',
        row({ kind: 'DEVICE_COPY', reason: 'DEVICE_MERGE' }),
        false,
      ],
      [
        'offline edits of another member',
        row({ kind: 'DEVICE_COPY', reason: 'OFFLINE_MERGE' }),
        false,
      ],
      [
        'an own held copy',
        row({ kind: 'DEVICE_COPY', reason: 'DEVICE_MERGE', createdById: ME }),
        true,
      ],
    ] as const)('%s: %s', (_name, copy, visible) => {
      expect(isVisibleTo(copy as Parameters<typeof isVisibleTo>[0], ME)).toBe(visible);
    });
  });

  describe('listSavedCopies', () => {
    it('drops rows the member may not see and maps a removed maker to null', async () => {
      const createdAt = new Date('2026-12-02T10:00:00Z');
      mockPrisma.$queryRaw.mockResolvedValue([
        {
          ...row(),
          createdAt,
          createdByName: 'Asha',
          userExists: true,
          deviceLabel: null,
          size: 10,
        },
        {
          ...row({ id: 'gone' }),
          createdAt,
          createdByName: null,
          userExists: false,
          deviceLabel: null,
          size: 3,
        },
        {
          ...row({ id: 'hidden', kind: 'DEVICE_COPY', reason: 'DEVICE_MERGE' }),
          createdAt,
          createdByName: null,
          userExists: true,
          deviceLabel: 'x',
          size: 1,
        },
      ]);

      const copies = await listSavedCopies('org-1', 'page-1', ME);

      expect(copies).toEqual([
        {
          id: 'copy-1',
          kind: 'SERVER_HTML',
          reason: 'ADOPTION',
          payloadFormat: 'HTML_PLAIN',
          deviceLabel: null,
          createdAt: '2026-12-02T10:00:00.000Z',
          createdBy: { id: 'user-2', name: 'Asha' },
          size: 10,
        },
        expect.objectContaining({ id: 'gone', createdBy: null }),
      ]);
    });

    it.each([
      ['a page that is not in this workspace', null, true, 'PAGE_NOT_FOUND'],
      ['a page in the trash', { trashedAt: new Date() }, true, 'PAGE_IN_TRASH'],
      ['a member who cannot read the page', { trashedAt: null }, false, 'PAGE_NO_ACCESS'],
    ])('refuses %s', async (_name, page, hasAccess, code) => {
      mockPrisma.page.findFirst.mockResolvedValue(page);
      checkPageAccess.mockResolvedValue({ hasAccess });

      await expect(listSavedCopies('org-1', 'page-1', ME)).rejects.toThrow(code);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('looks up the page in the workspace of the route only', async () => {
      await listSavedCopies('org-1', 'page-1', ME);
      expect(mockPrisma.page.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'page-1', organizationId: 'org-1' } })
      );
    });
  });

  describe('readSavedCopy', () => {
    it('sends a client form as stored, with no edit check', async () => {
      expect(await read()).toEqual({
        format: 'HTML_PLAIN',
        payload: Buffer.from('<p>old</p>').toString('base64'),
      });
      expect(mockPrisma.pageContentBackup.findFirst).toHaveBeenCalledWith({
        where: { id: 'copy-1', pageId: 'page-1', organizationId: 'org-1' },
      });
      expect(assertCanChange).not.toHaveBeenCalled();
    });

    it('opens YJS_LDYE for an editor and sends it as YJS_PLAIN', async () => {
      const state = Buffer.from([1, 2, 3, 4]);
      mockPrisma.pageContentBackup.findFirst.mockResolvedValue(
        row({ payloadFormat: 'YJS_LDYE', payload: new Uint8Array(encryptYjsState(state, 'org-1')) })
      );

      expect(await read()).toEqual({ format: 'YJS_PLAIN', payload: state.toString('base64') });
      expect(assertCanChange).toHaveBeenCalledWith('org-1', ['page-1'], ME);
    });

    it('refuses YJS_LDYE to a member who cannot edit, before it opens anything', async () => {
      mockPrisma.pageContentBackup.findFirst.mockResolvedValue(row({ payloadFormat: 'YJS_LDYE' }));
      assertCanChange.mockRejectedValue(new Error('PAGE_READ_ONLY'));

      await expect(read()).rejects.toThrow('PAGE_READ_ONLY');
    });

    it('answers SAVED_COPY_UNREADABLE when the encryption cannot be opened', async () => {
      mockPrisma.pageContentBackup.findFirst.mockResolvedValue(
        row({ payloadFormat: 'YJS_LDYE', payload: new Uint8Array(Buffer.from('LDYE-broken')) })
      );

      await expect(read()).rejects.toThrow('SAVED_COPY_UNREADABLE');
    });

    it.each([
      ['no row', null],
      ['a pending copy', row({ pending: true })],
      ['a held copy of another member', row({ kind: 'DEVICE_COPY', reason: 'DEVICE_MERGE' })],
    ])('answers SAVED_COPY_NOT_FOUND for %s', async (_name, found) => {
      mockPrisma.pageContentBackup.findFirst.mockResolvedValue(found);
      await expect(read()).rejects.toThrow('SAVED_COPY_NOT_FOUND');
    });

    it('checks the page before it reads a copy', async () => {
      mockPrisma.page.findFirst.mockResolvedValue({ trashedAt: new Date() });
      await expect(read()).rejects.toThrow('PAGE_IN_TRASH');
      expect(mockPrisma.pageContentBackup.findFirst).not.toHaveBeenCalled();
    });
  });
});
