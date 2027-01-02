import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import type { User } from '@librediary/shared';
import { useAuthStore } from '../auth';
import { useEncryption } from '@/composables/useEncryption';
import { authService } from '@/services';
import { encryptionService } from '@/services/encryption.service';
import { wipeLocalData } from '@/services/local-wipe';

vi.mock('@/services', () => ({
  authService: { logout: vi.fn(), login: vi.fn(), register: vi.fn() },
}));
vi.mock('@/services/local-wipe', () => ({ wipeLocalData: vi.fn() }));
vi.mock('@/services/encryption.service', () => ({
  encryptionService: { getWorkspaceKeyShare: vi.fn() },
}));
// The crypto module only matters for the workspace key: hand out a fresh one
vi.mock('@librediary/shared/crypto', () => ({
  openKeyShare: async () => new Uint8Array(32).fill(3),
}));

const user = { id: 'user-1', email: 'a@example.com', name: 'A' } as User;

describe('logout clears the E2EE keys', () => {
  const encryption = useEncryption();
  let master: Uint8Array;
  let secret: Uint8Array;
  let seed: Uint8Array;
  let workspaceKey: Uint8Array;
  // What was reachable at the moment the wipe started
  let atWipe: { master: unknown; unlocked: boolean }[];

  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    atWipe = [];
    vi.mocked(authService.logout).mockResolvedValue(undefined as never);
    vi.mocked(wipeLocalData).mockImplementation(async () => {
      atWipe.push({ master: encryption.masterKey.value, unlocked: encryption.isUnlocked.value });
    });
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockResolvedValue({
      sharedByPublicKey: '',
      nonce: '',
      encryptedKey: '',
    } as never);

    useAuthStore().setUser(user);
    master = new Uint8Array(32).fill(1);
    secret = new Uint8Array(32).fill(2);
    seed = new Uint8Array(32).fill(4);
    encryption.masterKey.value = master;
    encryption.privateKey.value = secret;
    encryption.pqPrivateKey.value = seed;
    encryption.isUnlocked.value = true;
    encryption.isSetUp.value = true;
    workspaceKey = (await encryption.getWorkspaceKey('org-1'))!.key;
    expect(workspaceKey).not.toBeNull();
  });

  async function expectCleared() {
    // The ref wraps the array, so check the original bytes
    expect(master.every((byte) => byte === 0)).toBe(true);
    expect(secret.every((byte) => byte === 0)).toBe(true);
    expect(seed.every((byte) => byte === 0)).toBe(true);
    expect(workspaceKey.every((byte) => byte === 0)).toBe(true);
    expect(encryption.masterKey.value).toBeNull();
    expect(encryption.privateKey.value).toBeNull();
    expect(encryption.pqPrivateKey.value).toBeNull();
    expect(encryption.isUnlocked.value).toBe(false);
    expect(encryption.isSetUp.value).toBe(false);
    await expect(encryption.getWorkspaceKey('org-1')).resolves.toBeNull();
  }

  it('zeroes and drops every key', async () => {
    await useAuthStore().logout();
    await expectCleared();
  });

  it('clears the keys before the one local wipe starts', async () => {
    await useAuthStore().logout();
    expect(wipeLocalData).toHaveBeenCalledTimes(1);
    expect(wipeLocalData).toHaveBeenCalledWith('user-1');
    expect(atWipe).toEqual([{ master: null, unlocked: false }]);
  });

  it('clears the keys when the server logout fails', async () => {
    vi.mocked(authService.logout).mockRejectedValue(new Error('offline'));
    await useAuthStore().logout();
    await expectCleared();
  });

  it('clears the keys when the local wipe fails', async () => {
    vi.mocked(wipeLocalData).mockRejectedValue(new AggregateError([], 'wipe failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await useAuthStore().logout();
    await expectCleared();
    errorSpy.mockRestore();
  });

  describe('another user after an expired session', () => {
    const other = { id: 'user-2', email: 'b@example.com', name: 'B' } as User;
    const session = (who: User) => ({ user: who, organizations: [], memberships: [] });

    const ways: [string, (who: User) => unknown][] = [
      ['setUser', (who) => useAuthStore().setUser(who)],
      [
        'login',
        (who) => {
          vi.mocked(authService.login).mockResolvedValue(session(who));
          return useAuthStore().login('x', 'y');
        },
      ],
      [
        'register',
        (who) => {
          vi.mocked(authService.register).mockResolvedValue(session(who));
          return useAuthStore().register('x', 'y', 'token');
        },
      ],
    ];

    it.each(ways)('does not inherit the keys through %s', async (_name, signIn) => {
      useAuthStore().expireSession();
      await signIn(other);
      await expectCleared();
    });

    it.each(ways)('leaves them to the same user through %s', async (_name, signIn) => {
      useAuthStore().expireSession();
      await signIn(user);
      expect(encryption.isUnlocked.value).toBe(true);
      expect(master[0]).toBe(1);
    });
  });
});
