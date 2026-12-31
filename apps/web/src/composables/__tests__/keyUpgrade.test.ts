/**
 * The change of an old user from classical to hybrid key shares, with real crypto. No step
 * may cost a member the access to a workspace.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as e2ee from '@librediary/shared/crypto';
import {
  ORG,
  PAGE_TEXT,
  USER,
  classicalShare,
  fakeKeyServer,
  fromBase64,
  oldUserKeys,
  openTab,
  readPage,
  sealPage,
  toBase64,
  type FakeKeyServer,
  type StoredShare,
} from '@/test/fake-key-server';

// Each unlock runs Argon2id with 64 MiB
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
vi.mock('@/services/local-wipe', () => ({ wipeLocalData: vi.fn() }));

const PASSPHRASE = 'first passphrase';

let old: Awaited<ReturnType<typeof oldUserKeys>>;
let workspaceKey: Uint8Array;
let share: StoredShare;
let page: string;
let server: FakeKeyServer;
let reported: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  old = await oldUserKeys(PASSPHRASE);
  workspaceKey = await e2ee.generateKey();
  share = await classicalShare(workspaceKey, old.keys.publicKey);
  page = await sealPage(workspaceKey);
});

beforeEach(() => {
  server = fakeKeyServer();
  server.users.set(USER, structuredClone(old.keys));
  server.setShare(structuredClone(share));
  reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function unlockedTab(passphrase = PASSPHRASE) {
  const tab = await openTab();
  await tab.unlock(passphrase);
  return tab;
}

/** What must hold after every end of the upgrade: a new tab reads, and the server is done. */
async function expectUpgradedAndReadable() {
  const tab = await unlockedTab();
  expect(await readPage(tab, page)).toBe(PAGE_TEXT);
  await tab.upgradeKeyShares([ORG]);
  expect(server.share()).toMatchObject({ version: 2, nonce: '', previousShare: null });
  const reloaded = await unlockedTab();
  expect(await readPage(reloaded, page)).toBe(PAGE_TEXT);
}

describe('an old user after the update', () => {
  it('reads a page at once, gets a version 2 share, and reads again after a reload', async () => {
    const tab = await unlockedTab();
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
    expect(server.share()!.version).toBe(1);

    await tab.upgradeKeyShares([ORG]);

    expect(server.users.get(USER)!.pqPublicKey).not.toBeNull();
    expect(server.share()).toMatchObject({ version: 2, previousShare: null });
    expect(server.share()!.encryptedKey).not.toBe(share.encryptedKey);
    const reloaded = await unlockedTab();
    expect(await readPage(reloaded, page)).toBe(PAGE_TEXT);
    expect(reported).not.toHaveBeenCalled();
  });

  it('keeps the old key and salt', async () => {
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    const { publicKey, encryptedPrivateKey, keySalt } = server.users.get(USER)!;
    expect({ publicKey, encryptedPrivateKey, keySalt }).toEqual({
      publicKey: old.keys.publicKey,
      encryptedPrivateKey: old.keys.encryptedPrivateKey,
      keySalt: old.keys.keySalt,
    });
  });

  it('leaves the share of a user who never signs in as it is, and it still opens', async () => {
    const absent = await oldUserKeys('another passphrase');
    server.users.set('user-2', absent.keys);
    const theirs = await classicalShare(workspaceKey, absent.keys.publicKey);
    server.setShare(structuredClone(theirs), ORG, 'user-2');

    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);

    expect(server.share(ORG, 'user-2')).toEqual(theirs);
    server.signIn('user-2');
    const later = await openTab('user-2');
    await later.unlock('another passphrase');
    expect(await readPage(later, page)).toBe(PAGE_TEXT);
  });

  it('changes nothing on a second run', async () => {
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    const after = structuredClone(server.share());
    server.requests.length = 0;
    await tab.upgradeKeyShares([ORG]);
    expect(server.share()).toEqual(after);
    expect(server.requests.filter((route) => route.startsWith('POST'))).toEqual([]);
  });

  it('goes on with the other workspaces when one has no share or a damaged one', async () => {
    server.setShare({ ...share, encryptedKey: toBase64(new Uint8Array(48)) }, 'org-damaged');
    const tab = await unlockedTab();
    await tab.upgradeKeyShares(['org-none', 'org-damaged', ORG]);
    expect(server.share('org-damaged')!.version).toBe(1);
    expect(server.share()!.version).toBe(2);
    // The missing share is normal, the damaged one is not
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it('sends the client version with every read of the keys', async () => {
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    // The fake server answers 409 CLIENT_TOO_OLD to a read with no version from here on
    await expect(unlockedTab()).resolves.toBeDefined();
    expect(reported).not.toHaveBeenCalled();
  });
});

describe('guard (a): only the stored hybrid key counts', () => {
  it('drops its own pair when another tab was first', async () => {
    const winner = await e2ee.generateHybridKeyPair();
    const wrapped = toBase64(await e2ee.wrapKey(winner.privateKey, old.masterKey));
    const tab = await unlockedTab();
    server.onRequest((route) => {
      if (route !== 'POST /pq-keys') return;
      const keys = server.users.get(USER)!;
      keys.pqPublicKey = toBase64(winner.publicKey);
      keys.encryptedPqPrivateKey = wrapped;
    });

    await tab.upgradeKeyShares([ORG]);

    expect(server.users.get(USER)!.pqPublicKey).toBe(toBase64(winner.publicKey));
    expect(tab.pqPrivateKey.value).toEqual(winner.privateKey);
    await expectUpgradedAndReadable();
  });

  it('adds no hybrid key wrapped under a passphrase that changed meanwhile', async () => {
    const tab = await unlockedTab();
    server.users.get(USER)!.keySalt = toBase64(new Uint8Array(16).fill(9));
    await tab.upgradeKeyShares([ORG]);
    expect(server.users.get(USER)!.pqPublicKey).toBeNull();
    expect(server.share()).toEqual(share);
  });
});

describe('guard (b): the new share must open before it replaces the old one', () => {
  it('keeps version 1 and reports when the stored public key is for another private key', async () => {
    const mine = await e2ee.generateHybridKeyPair();
    const other = await e2ee.generateHybridKeyPair();
    Object.assign(server.users.get(USER)!, {
      pqPublicKey: toBase64(other.publicKey),
      encryptedPqPrivateKey: toBase64(await e2ee.wrapKey(mine.privateKey, old.masterKey)),
    });

    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);

    expect(server.requests).not.toContain('POST /key-share/upgrade');
    expect(server.share()).toEqual(share);
    expect(reported).toHaveBeenCalled();
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
  });

  it('keeps version 1 when the stored hybrid private key does not open', async () => {
    const pair = await e2ee.generateHybridKeyPair();
    Object.assign(server.users.get(USER)!, {
      pqPublicKey: toBase64(pair.publicKey),
      encryptedPqPrivateKey: toBase64(new Uint8Array(40).fill(7)),
    });
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    expect(server.share()).toEqual(share);
    expect(reported).toHaveBeenCalled();
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
  });
});

describe('guard (c): the replaced share stays until version 2 opened', () => {
  /** The row after an upgrade that was never confirmed, with the new share damaged or not. */
  async function halfUpgraded(damaged: boolean) {
    const tab = await unlockedTab();
    server.onRequest((route) => {
      if (route === 'POST /key-share/confirm') throw new TypeError('Failed to fetch');
    });
    await tab.upgradeKeyShares([ORG]);
    server.onRequest(null);
    reported.mockClear();
    const row = server.share()!;
    expect(row.previousShare).toMatchObject({ encryptedKey: share.encryptedKey });
    if (!damaged) return;
    const bytes = fromBase64(row.encryptedKey);
    bytes[20]! ^= 1;
    server.setShare({ ...row, encryptedKey: toBase64(bytes) });
  }

  it('confirms an upgrade that was cut off', async () => {
    await halfUpgraded(false);
    const row = server.share()!;
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    expect(server.share()).toEqual({ ...row, previousShare: null });
  });

  it('reads with the old share when the new one is damaged, then repairs it', async () => {
    await halfUpgraded(true);
    const tab = await unlockedTab();
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
    await expectUpgradedAndReadable();
  });

  it('confirms when the replaced share opens nothing', async () => {
    await halfUpgraded(false);
    const row = server.share()!;
    const encryptedKey = toBase64(new Uint8Array(48));
    server.setShare({ ...row, previousShare: { ...row.previousShare!, encryptedKey } });
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    expect(server.share()!.previousShare).toBeNull();
  });

  it('never confirms a new share that holds another workspace key', async () => {
    await halfUpgraded(false);
    const row = server.share()!;
    const wrong = await e2ee.wrapKeyForRecipient(
      await e2ee.generateKey(),
      fromBase64(server.users.get(USER)!.pqPublicKey!),
      { organizationId: ORG, userId: USER }
    );
    const { encryptedKey, kemCiphertext } = wrong;
    server.setShare({ ...row, encryptedKey, kemCiphertext });
    const tab = await unlockedTab();
    await tab.upgradeKeyShares([ORG]);
    expect(server.share()!.previousShare).toEqual(row.previousShare);
    expect(reported).toHaveBeenCalled();
  });
});

describe('an upgrade that is cut off', () => {
  // GET data, POST pq-keys, GET data, GET share, POST upgrade, GET share, POST confirm
  const STEPS = [1, 2, 3, 4, 5, 6, 7];

  it('has seven requests', async () => {
    const tab = await unlockedTab();
    server.requests.length = 0;
    await tab.upgradeKeyShares([ORG]);
    expect(server.requests).toEqual([
      'GET /data',
      'POST /pq-keys',
      'GET /data',
      'GET /key-share',
      'POST /key-share/upgrade',
      'GET /key-share',
      'POST /key-share/confirm',
    ]);
  });

  it.each(
    STEPS.flatMap((step) => [
      [step, 'request'],
      [step, 'answer'],
    ]) as [number, 'request' | 'answer'][]
  )('at request %i with the %s lost: the next tab reads and ends it', async (step, loses) => {
    const tab = await unlockedTab();
    server.cutAt(step, loses);
    await tab.upgradeKeyShares([ORG]);
    server.reconnect();
    await expectUpgradedAndReadable();
  });
});

describe('two tabs at once', () => {
  it('leave one valid share and one hybrid key', async () => {
    const first = await unlockedTab();
    const second = await unlockedTab();
    // Both have passed the read of the keys before either adds one
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    server.onRequest((route) => {
      if (route !== 'POST /pq-keys') return;
      if (++waiting === 2) release();
      return both;
    });

    await Promise.all([first.upgradeKeyShares([ORG]), second.upgradeKeyShares([ORG])]);

    expect(waiting).toBe(2);
    expect(server.share()).toMatchObject({ version: 2, previousShare: null });
    expect(first.pqPrivateKey.value).toEqual(second.pqPrivateKey.value);
    expect(await readPage(first, page)).toBe(PAGE_TEXT);
    expect(await readPage(second, page)).toBe(PAGE_TEXT);
    await expectUpgradedAndReadable();
    expect(reported).not.toHaveBeenCalled();
  });

  it('leave one valid share when both replace it at the same moment', async () => {
    const first = await unlockedTab();
    const second = await unlockedTab();
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    server.onRequest((route) => {
      if (route !== 'POST /key-share/upgrade' || waiting === 2) return;
      if (++waiting === 2) release();
      return both;
    });

    await Promise.all([first.upgradeKeyShares([ORG]), second.upgradeKeyShares([ORG])]);

    await expectUpgradedAndReadable();
  });

  it('open a version 2 share in a tab that was unlocked before the hybrid key existed', async () => {
    const early = await unlockedTab();
    const other = await unlockedTab();
    await other.upgradeKeyShares([ORG]);
    expect(await readPage(early, page)).toBe(PAGE_TEXT);
  });
});

describe('a lock during the upgrade', () => {
  it.each([1, 2, 3, 4, 5, 6, 7])(
    'at request %i: sends nothing more and costs no access',
    async (n) => {
      const tab = await unlockedTab();
      const held = [tab.masterKey.value!, tab.privateKey.value!];
      server.requests.length = 0;
      server.onRequest(() => {
        if (server.requests.length === n - 1) tab.clearKeys();
      });

      await tab.upgradeKeyShares([ORG]);

      expect(server.requests).toHaveLength(n);
      expect(tab.pqPrivateKey.value).toBeNull();
      expect(held.every((key) => key.every((byte) => byte === 0))).toBe(true);
      // A lock is no failure
      expect(reported).not.toHaveBeenCalled();
      server.onRequest(null);
      await expectUpgradedAndReadable();
    }
  );

  it('does nothing at all when the tab is locked', async () => {
    const tab = await openTab();
    await tab.upgradeKeyShares([ORG]);
    expect(server.requests).toEqual([]);
  });
});

it('never writes a key or a share to the log', async () => {
  const lines: unknown[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push(...args));
  }
  const tab = await unlockedTab();
  server.cutAt(5, 'answer');
  await tab.upgradeKeyShares([ORG]);
  const text = lines.map((line) => (line instanceof Error ? line.stack : String(line))).join('\n');
  expect(text).not.toBe('');
  for (const secret of [
    toBase64(tab.masterKey.value!),
    toBase64(tab.pqPrivateKey.value!),
    toBase64(workspaceKey),
    share.encryptedKey,
    server.share()!.encryptedKey,
  ]) {
    expect(text).not.toContain(secret);
  }
});

describe('startKeyUpgrade', () => {
  it('covers every workspace with key shares, also one that is no longer encrypted', async () => {
    server.setShare(structuredClone(share), 'org-files');
    server.setShare(structuredClone(share), 'org-plain');
    const tab = await unlockedTab();
    const { createPinia, setActivePinia } = await import('pinia');
    setActivePinia(createPinia());
    const { useAuthStore } = await import('@/stores/auth');
    const { startKeyUpgrade } = await import('../keyUpgrade');
    useAuthStore().setUser({ id: USER } as never);
    useAuthStore().setOrganizations([
      { id: ORG, isEncrypted: true, hasFileKeys: true },
      { id: 'org-files', isEncrypted: false, hasFileKeys: true },
      { id: 'org-plain', isEncrypted: false, hasFileKeys: false },
    ] as never);

    expect(startKeyUpgrade()).toBeUndefined();

    await vi.waitFor(() => expect(server.share('org-files')!.version).toBe(2), 10_000);
    expect(server.share()!.version).toBe(2);
    expect(server.share('org-plain')!.version).toBe(1);
    expect(tab.isUnlocked.value).toBe(true);
  });
});
