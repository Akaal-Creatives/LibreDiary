/**
 * Setup, unlock and recovery with the recovery key, with real crypto against an in-memory
 * server that has the rules of the real one.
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
} from '@/test/fake-key-server';

// Each unlock runs Argon2id with 64 MiB
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
vi.mock('@/services/local-wipe', () => ({ wipeLocalData: vi.fn() }));

let old: Awaited<ReturnType<typeof oldUserKeys>>;
let workspaceKey: Uint8Array;
let page: string;
let server: FakeKeyServer;

beforeAll(async () => {
  old = await oldUserKeys('first passphrase');
  workspaceKey = await e2ee.generateKey();
  page = await sealPage(workspaceKey);
});

beforeEach(async () => {
  server = fakeKeyServer();
  server.users.set(USER, structuredClone(old.keys));
  server.setShare(await classicalShare(workspaceKey, old.keys.publicKey));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function unlockedTab(passphrase: string) {
  const tab = await openTab();
  await tab.unlock(passphrase);
  return tab;
}

describe('setupEncryption', () => {
  it('makes both key pairs, and both private keys open after a reload', async () => {
    server.users.clear();
    const tab = await openTab();
    await tab.setupEncryption('first passphrase');
    const stored = server.users.get(USER)!;
    const own = await e2ee.wrapKeyForRecipient(workspaceKey, fromBase64(stored.pqPublicKey!), {
      organizationId: ORG,
      userId: USER,
    });
    server.setShare({ ...own, nonce: '', sharedByPublicKey: '', previousShare: null });

    const reloaded = await unlockedTab('first passphrase');

    expect(reloaded.pqPrivateKey.value).toEqual(tab.pqPrivateKey.value);
    expect(reloaded.privateKey.value).toEqual(tab.privateKey.value);
    expect(await readPage(reloaded, page)).toBe(PAGE_TEXT);
    // Nothing is left for the upgrade to do
    server.requests.length = 0;
    await reloaded.upgradeKeyShares([ORG]);
    expect(server.requests).toEqual(['GET /data', 'GET /key-share']);
  });
});

describe.each([
  ['before the upgrade', false],
  ['after the upgrade', true],
])('recovery %s', (_when, upgraded) => {
  beforeEach(async () => {
    if (!upgraded) return;
    const tab = await unlockedTab('first passphrase');
    await tab.upgradeKeyShares([ORG]);
    expect(server.share()!.version).toBe(2);
  });

  it('reads a page after recovery and a new unlock', async () => {
    const before = structuredClone(server.users.get(USER)!);
    const share = structuredClone(server.share());
    const tab = await openTab();
    const { recoveryKey } = await tab.recoverWithRecoveryKey(old.recoveryKey, 'second passphrase');
    expect(recoveryKey).not.toBe(old.recoveryKey);
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);

    // The public keys and the share are the same; each private key is wrapped again
    const after = server.users.get(USER)!;
    expect(server.share()).toEqual(share);
    expect(after.publicKey).toBe(before.publicKey);
    expect(after.pqPublicKey).toBe(before.pqPublicKey);
    expect(after.encryptedPrivateKey).not.toBe(before.encryptedPrivateKey);
    if (upgraded) expect(after.encryptedPqPrivateKey).not.toBe(before.encryptedPqPrivateKey);
    else expect(after.encryptedPqPrivateKey).toBeNull();

    const reloaded = await unlockedTab('second passphrase');
    expect(await readPage(reloaded, page)).toBe(PAGE_TEXT);
    await reloaded.upgradeKeyShares([ORG]);
    expect(server.share()).toMatchObject({ version: 2, previousShare: null });
    expect(await readPage(await unlockedTab('second passphrase'), page)).toBe(PAGE_TEXT);
  });

  it('stops the old passphrase and the old recovery key', async () => {
    const tab = await openTab();
    await tab.recoverWithRecoveryKey(old.recoveryKey, 'second passphrase');
    tab.clearKeys();

    await expect(tab.unlock('first passphrase')).rejects.toThrow();
    expect(tab.isUnlocked.value).toBe(false);
    await expect(tab.recoverWithRecoveryKey(old.recoveryKey, 'third passphrase')).rejects.toThrow();
    expect(tab.isUnlocked.value).toBe(false);
    await expect(tab.unlock('second passphrase')).resolves.toBeUndefined();
  });
});

describe('recovery while another tab adds the hybrid key', () => {
  it('reads the new key and wraps both private keys', async () => {
    const other = await unlockedTab('first passphrase');
    const tab = await openTab();
    let raced = false;
    server.onRequest(async (route) => {
      if (route !== 'POST /recover' || raced) return;
      raced = true;
      await other.upgradeKeyShares([ORG]);
    });

    await tab.recoverWithRecoveryKey(old.recoveryKey, 'second passphrase');

    expect(server.requests.filter((route) => route === 'POST /recover')).toHaveLength(2);
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
    expect(await readPage(await unlockedTab('second passphrase'), page)).toBe(PAGE_TEXT);
  });

  it('gives up after one more try, and leaves the keys as they were', async () => {
    const tab = await openTab();
    const before = structuredClone(server.users.get(USER));
    const real = fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) =>
      input.endsWith('/recover')
        ? (server.requests.push('POST /recover'),
          Promise.resolve(
            Response.json(
              { success: false, error: { code: 'HYBRID_KEY_REQUIRED', message: '' } },
              { status: 409 }
            )
          ))
        : real(input, init)
    );
    await expect(
      tab.recoverWithRecoveryKey(old.recoveryKey, 'second passphrase')
    ).rejects.toMatchObject({ code: 'HYBRID_KEY_REQUIRED' });
    expect(server.requests.filter((route) => route === 'POST /recover')).toHaveLength(2);
    expect(tab.isUnlocked.value).toBe(false);
    expect(server.users.get(USER)).toEqual(before);
  });
});

describe('readWorkspaceKey says why there is no key', () => {
  let tab: Awaited<ReturnType<typeof openTab>>;
  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    tab = await unlockedTab('first passphrase');
  });

  it('noShare: only when the server has no share for the user', async () => {
    await expect(tab.readWorkspaceKey('org-other')).resolves.toEqual({ kind: 'noShare' });
  });

  it('notOpened: the share is there and does not open', async () => {
    server.setShare({ ...server.share()!, encryptedKey: toBase64(new Uint8Array(48)) });
    await expect(tab.readWorkspaceKey(ORG)).resolves.toEqual({ kind: 'notOpened' });
    expect(await tab.getWorkspaceKey(ORG)).toBeNull();
  });

  it('notOpened: a version that this client does not know', async () => {
    server.setShare({ ...server.share()!, version: 3 });
    await expect(tab.readWorkspaceKey(ORG)).resolves.toEqual({ kind: 'notOpened' });
  });

  it('unread: the server gives no answer, and the next read works', async () => {
    server.cutAt(1, 'request');
    await expect(tab.readWorkspaceKey(ORG)).resolves.toEqual({ kind: 'unread' });
    server.reconnect();
    await expect(tab.readWorkspaceKey(ORG)).resolves.toMatchObject({ kind: 'key' });
  });

  it('locked: the keys left during the read, and no key stays behind', async () => {
    server.onRequest(() => tab.clearKeys());
    await expect(tab.readWorkspaceKey(ORG)).resolves.toEqual({ kind: 'locked' });
    server.onRequest(null);
    expect(await tab.getWorkspaceKey(ORG)).toBeNull();
  });
});

describe('a workspace key in memory is checked again after a day', () => {
  const DAY = 24 * 60 * 60 * 1000;
  let tab: Awaited<ReturnType<typeof openTab>>;
  let start: number;
  let held: Uint8Array;

  beforeEach(async () => {
    tab = await unlockedTab('first passphrase');
    start = Date.now();
    held = (await tab.getWorkspaceKey(ORG))!.key;
    server.requests.length = 0;
  });

  const later = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(start + ms);

  it('asks nothing before that', async () => {
    later(DAY / 2);
    expect((await tab.getWorkspaceKey(ORG))!.key).toBe(held);
    expect(server.requests).toEqual([]);
  });

  it('keeps the same key, and asks once', async () => {
    later(DAY + 60_000);
    expect((await tab.getWorkspaceKey(ORG))!.key).toBe(held);
    expect((await tab.getWorkspaceKey(ORG))!.key).toBe(held);
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
    expect(server.requests).toEqual(['GET /key-share']);
  });

  it('seals with the new key when the workspace got one, and zeroes the old', async () => {
    const newKey = await e2ee.generateKey();
    server.setShare(await classicalShare(newKey, old.keys.publicKey));
    later(8 * DAY);
    const reads = await Promise.all([tab.getWorkspaceKey(ORG), tab.getWorkspaceKey(ORG)]);
    expect(reads.map((read) => read!.key)).toEqual([newKey, newKey]);
    expect(held.every((byte) => byte === 0)).toBe(true);
  });

  it('gives an open page the new key too, and nothing after a lock', async () => {
    const { workspaceCipher } = await import('../useWorkspaceCipher');
    const cipher = (await workspaceCipher(ORG))!;
    const newKey = await e2ee.generateKey();
    server.setShare(await classicalShare(newKey, old.keys.publicKey));
    later(8 * DAY);
    const sealed = await cipher.encrypt(new Uint8Array([1, 2]));
    expect(await tab.decryptBinary(sealed.sealed, newKey)).toEqual(new Uint8Array([1, 2]));
    expect(await cipher.decrypt(sealed)).toEqual(new Uint8Array([1, 2]));
    tab.clearKeys();
    await expect(cipher.encrypt(new Uint8Array([1]))).rejects.toThrow('locked');
  });

  it('holds no key any more when the purge deleted the share', async () => {
    server.shares.clear();
    later(8 * DAY);
    await expect(tab.readWorkspaceKey(ORG)).resolves.toEqual({ kind: 'noShare' });
    expect(held.every((byte) => byte === 0)).toBe(true);
  });

  it('keeps the key while the server gives no answer: offline work goes on', async () => {
    server.cutAt(1, 'request');
    later(8 * DAY);
    expect((await tab.getWorkspaceKey(ORG))!.key).toBe(held);
    server.reconnect();
    server.shares.clear();
    await expect(tab.readWorkspaceKey(ORG)).resolves.toEqual({ kind: 'noShare' });
  });
});

it('never gives out content sealed with a key that was zeroed meanwhile', async () => {
  const tab = await unlockedTab('first passphrase');
  const key = (await tab.getWorkspaceKey(ORG))!;
  const sealing = [
    () => tab.encryptContent('text', key),
    () => tab.encryptBinary(new Uint8Array([1]), key),
    () => tab.sealFile(new Uint8Array([1]), key, ORG),
  ];
  for (const seal of sealing) await expect(seal()).resolves.toBeDefined();
  tab.clearKeys();
  for (const seal of sealing) await expect(seal()).rejects.toThrow(/cleared/);
});
