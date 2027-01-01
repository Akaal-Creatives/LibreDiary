import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { generateKey, sealSyncEntry } from '@librediary/shared/crypto';
import { ENTRY_KIND_SNAPSHOT, ENTRY_KIND_UPDATE } from '@librediary/shared/utils';
import { UnreadableEntryError } from '@/services/entry-cipher';
import type * as Encryption from '../useEncryption';
import { KeysClearedError } from '../useEncryption';
import { WorkspaceLockedError, workspaceEntryCipher } from '../useWorkspaceCipher';

const ORG = 'org-1';
const TEXT = new TextEncoder().encode('an update');
const isUnlocked = ref(true);
let key: Uint8Array | null;

vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({}) }));
vi.mock('../useEncryption', async (original) => ({
  ...(await original<typeof Encryption>()),
  useEncryption: () => ({ isUnlocked, getWorkspaceKey: async () => key }),
}));

beforeEach(async () => {
  isUnlocked.value = true;
  key = await generateKey();
});

afterEach(() => vi.restoreAllMocks());

describe('workspaceEntryCipher', () => {
  it('seals and opens an entry of each kind', async () => {
    const cipher = (await workspaceEntryCipher(ORG))!;
    for (const kind of [ENTRY_KIND_UPDATE, ENTRY_KIND_SNAPSHOT] as const) {
      expect(await cipher.open(await cipher.seal(kind, TEXT))).toEqual({ kind, bytes: TEXT });
    }
  });

  it('is null without a key', async () => {
    key = null;
    expect(await workspaceEntryCipher(ORG)).toBeNull();
    key = await generateKey();
    isUnlocked.value = false;
    expect(await workspaceEntryCipher(ORG)).toBeNull();
  });

  it('takes the key that the workspace has at each use', async () => {
    const cipher = (await workspaceEntryCipher(ORG))!;
    key = await generateKey();
    const entry = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    expect((await cipher.open(entry)).bytes).toEqual(TEXT);
  });

  it('says that an entry is unreadable only when the entry is the reason', async () => {
    const cipher = (await workspaceEntryCipher(ORG))!;
    const entry = await cipher.seal(ENTRY_KIND_UPDATE, TEXT);
    const foreign = await sealSyncEntry(key!, 'org-2', ENTRY_KIND_UPDATE, TEXT);
    await expect(cipher.open(foreign)).rejects.toThrow(UnreadableEntryError);
    await expect(cipher.open(new Uint8Array(3))).rejects.toThrow(UnreadableEntryError);

    isUnlocked.value = false;
    await expect(cipher.open(entry)).rejects.toThrow(WorkspaceLockedError);
    await expect(cipher.seal(ENTRY_KIND_UPDATE, TEXT)).rejects.toThrow(WorkspaceLockedError);
    isUnlocked.value = true;
    key!.fill(0);
    await expect(cipher.open(entry)).rejects.not.toThrow(UnreadableEntryError);
  });

  it.each(['encrypt', 'decrypt'] as const)(
    'gives nothing when a lock clears the key while the browser runs %s',
    async (step) => {
      const cipher = (await workspaceEntryCipher(ORG))!;
      const entry = await cipher.seal(ENTRY_KIND_UPDATE, TEXT);
      const real = crypto.subtle[step].bind(crypto.subtle);
      vi.spyOn(crypto.subtle, step).mockImplementationOnce(async (...args) => {
        const result = await real(...args);
        key!.fill(0);
        return result;
      });
      const work = step === 'encrypt' ? cipher.seal(ENTRY_KIND_UPDATE, TEXT) : cipher.open(entry);
      await expect(work).rejects.toThrow(KeysClearedError);
    }
  );
});
