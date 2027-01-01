// The limit of sealed entries that comes with a session, and the sign-out with an open page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Organization, User } from '@librediary/shared';

const service = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  acceptInvite: vi.fn(),
}));
vi.mock('@/services', () => ({ authService: service }));
vi.mock('@/services/local-wipe', () => ({ wipeLocalData: vi.fn() }));

import { useAuthStore } from '../auth';
import { openPageWork } from '@/services/open-page-work';

const answer = (limit?: unknown) => ({
  user: { id: 'u1' } as User,
  organizations: [{ id: 'org-1' } as Organization],
  memberships: [],
  ...(limit !== undefined && { e2eeEntryMaxBytes: limit }),
});

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.clearAllMocks());

describe('the limit of sealed entries', () => {
  it('comes from the session check, the sign-in and an accepted invite', async () => {
    const auth = useAuthStore();
    service.getCurrentUser.mockResolvedValue(answer(1000));
    await auth.initialize();
    expect(auth.entryMaxBytes).toBe(1000);
    service.login.mockResolvedValue(answer(2000));
    await auth.login({ email: 'a@example.com', password: 'x' });
    expect(auth.entryMaxBytes).toBe(2000);
    service.acceptInvite.mockResolvedValue(answer(3000));
    await auth.acceptInvite('token');
    expect(auth.entryMaxBytes).toBe(3000);
  });

  it.each([undefined, 0, -1, 1.5, '1000', null])('is never guessed from %s', async (limit) => {
    service.getCurrentUser.mockResolvedValue(answer(limit));
    const auth = useAuthStore();
    await auth.initialize();
    expect(auth.entryMaxBytes).toBeNull();
  });
});

describe('sign-out with an open encrypted page', () => {
  it('sends the last edits while the session still works', async () => {
    const order: string[] = [];
    const page = { finish: async () => void order.push('edits') };
    openPageWork.add(page);
    service.logout.mockImplementation(async () => void order.push('sign-out'));
    try {
      await useAuthStore().logout();
    } finally {
      openPageWork.remove(page);
    }
    expect(order).toEqual(['edits', 'sign-out']);
  });
});
