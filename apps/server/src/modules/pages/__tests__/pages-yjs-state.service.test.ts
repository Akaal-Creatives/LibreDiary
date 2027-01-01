// The read that lets a browser make the saved text of a page that has only a state
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, assertCanChange } = vi.hoisted(() => ({
  mockPrisma: {
    page: { findFirst: vi.fn() },
    organization: { findUnique: vi.fn(async () => ({ contentFormat: 1 })) },
  },
  assertCanChange: vi.fn(),
}));
vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../permissions/permissions.service.js', () => ({ assertCanChange }));

import { getUnconvertedState } from '../pages.service.js';
import { encryptYjsState } from '../../collaboration/yjs-encrypt.js';

const STATE = Buffer.from([1, 2, 3, 4, 5]);
const page = {
  id: 'page-1',
  organizationId: 'org-1',
  htmlContent: null,
  yjsState: new Uint8Array(STATE),
  trashedAt: null,
  contentRevision: 3,
};
const read = () => getUnconvertedState('org-1', 'page-1', 'user-1');

describe('getUnconvertedState', () => {
  beforeEach(() => {
    mockPrisma.page.findFirst.mockReset().mockResolvedValue(page);
    assertCanChange.mockReset();
  });

  it('returns the state and the revision it was read with', async () => {
    expect(await read()).toEqual({ state: STATE.toString('base64'), contentRevision: 3 });
    expect(mockPrisma.page.findFirst).toHaveBeenCalledWith({
      where: { id: 'page-1', organizationId: 'org-1' },
    });
    expect(assertCanChange).toHaveBeenCalledWith('org-1', ['page-1'], 'user-1');
  });

  it('removes the encryption of the stored state', async () => {
    mockPrisma.page.findFirst.mockResolvedValue({
      ...page,
      yjsState: new Uint8Array(encryptYjsState(STATE, 'org-1')),
    });

    expect((await read()).state).toBe(STATE.toString('base64'));
  });

  it.each([
    ['a page that is not in this workspace', null, 'PAGE_NOT_FOUND'],
    ['a page in the bin', { ...page, trashedAt: new Date() }, 'PAGE_IN_TRASH'],
    ['a page with saved text', { ...page, htmlContent: '<p>x</p>' }, 'PAGE_HAS_SAVED_TEXT'],
    ['a page with an empty saved body', { ...page, htmlContent: '' }, 'PAGE_HAS_SAVED_TEXT'],
    ['a page with no state', { ...page, yjsState: null }, 'PAGE_STATE_NOT_FOUND'],
    [
      'a state the server cannot decrypt',
      { ...page, yjsState: new Uint8Array(encryptYjsState(STATE, 'org-2')) },
      'PAGE_STATE_UNREADABLE',
    ],
  ])('refuses %s', async (_name, found, error) => {
    mockPrisma.page.findFirst.mockResolvedValue(found);

    await expect(read()).rejects.toThrow(error);
  });

  it('refuses a member who cannot edit', async () => {
    assertCanChange.mockRejectedValue(new Error('PAGE_READ_ONLY'));

    await expect(read()).rejects.toThrow('PAGE_READ_ONLY');
  });
});
