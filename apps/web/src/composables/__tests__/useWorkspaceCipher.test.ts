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
let keyEpoch: number;
const state = async () => (key ? { kind: 'key', key, keyEpoch } : { kind: 'noShare' });

vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({}) }));
vi.mock('../useEncryption', async (original) => ({
  ...(await original<typeof Encryption>()),
  useEncryption: () => ({
    isUnlocked,
    getWorkspaceKey: async () => key && { key, keyEpoch },
    readWorkspaceKey: state,
    readWorkspaceKeyOf: async (_org: string, number: number) =>
      number === keyEpoch ? state() : { kind: 'noShare' },
  }),
}));

beforeEach(async () => {
  isUnlocked.value = true;
  keyEpoch = 1;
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

  it('stays with one key: it never seals or opens with the next one', async () => {
    const cipher = (await workspaceEntryCipher(ORG))!;
    expect(cipher.keyEpoch).toBe(1);
    const old = await cipher.seal(ENTRY_KIND_UPDATE, TEXT);
    key = await generateKey();
    keyEpoch = 2;
    // The server has no share of the old key for this member any more
    await expect(cipher.seal(ENTRY_KIND_UPDATE, TEXT)).rejects.toThrow(WorkspaceLockedError);
    await expect(cipher.open(old)).rejects.toThrow(WorkspaceLockedError);
    expect((await workspaceEntryCipher(ORG))!.keyEpoch).toBe(2);
    expect(await workspaceEntryCipher(ORG, 1)).toBeNull();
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
