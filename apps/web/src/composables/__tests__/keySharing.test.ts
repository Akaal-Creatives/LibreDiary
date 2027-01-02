/** New key shares for other members and for a new workspace key, with real crypto. */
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

const MEMBER = 'user-2';
let admin: Awaited<ReturnType<typeof oldUserKeys>>;
let member: Awaited<ReturnType<typeof oldUserKeys>>;
let workspaceKey: Uint8Array;
let page: string;
let server: FakeKeyServer;

beforeAll(async () => {
  admin = await oldUserKeys('admin passphrase');
  member = await oldUserKeys('member passphrase');
  workspaceKey = await e2ee.generateKey();
});

beforeEach(async () => {
  page = await sealPage(workspaceKey);
  server = fakeKeyServer();
  server.users.set(USER, structuredClone(admin.keys));
  server.users.set(MEMBER, structuredClone(member.keys));
  server.members.set(ORG, [USER, MEMBER]);
  server.setShare(await classicalShare(workspaceKey, admin.keys.publicKey));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** An unlocked tab of the admin, with the sharing functions of the same tab. */
async function adminTab() {
  const tab = await openTab();
  await tab.unlock('admin passphrase');
  return { ...tab, ...(await import('../keySharing')) };
}

/** The keys of the member as the pending list shows them. */
function pendingKeys() {
  const { publicKey, pqPublicKey } = server.users.get(MEMBER)!;
  return { userId: MEMBER, publicKey, pqPublicKey };
}

async function giveMemberHybridKey() {
  const pair = await e2ee.generateHybridKeyPair();
  Object.assign(server.users.get(MEMBER)!, {
    pqPublicKey: toBase64(pair.publicKey),
    encryptedPqPrivateKey: toBase64(await e2ee.wrapKey(pair.privateKey, member.masterKey)),
  });
}

async function memberReads() {
  server.signIn(MEMBER);
  const tab = await openTab(MEMBER);
  await tab.unlock('member passphrase');
  return readPage(tab, page);
}

describe('grantAccess', () => {
  it('writes version 2 for a member with a hybrid key, and the member reads', async () => {
    await giveMemberHybridKey();
    const tab = await adminTab();
    await tab.grantAccess(ORG, pendingKeys());
    expect(server.share(ORG, MEMBER)!.version).toBe(2);
    expect(await memberReads()).toBe(PAGE_TEXT);
  });

  it('writes version 1 for a member with no hybrid key, and the member reads', async () => {
    const tab = await adminTab();
    await tab.grantAccess(ORG, pendingKeys());
    expect(server.share(ORG, MEMBER)!.version).toBe(1);
    expect(await memberReads()).toBe(PAGE_TEXT);
  });

  it('is refused, and writes nothing, when the member got a hybrid key meanwhile', async () => {
    const seen = pendingKeys();
    await giveMemberHybridKey();
    const tab = await adminTab();
    await expect(tab.grantAccess(ORG, seen)).rejects.toMatchObject({
      code: 'KEY_SHARE_VERSION_TOO_OLD',
    });
    expect(server.share(ORG, MEMBER)).toBeUndefined();
  });

  it('sends no version 1 share when the server has another X25519 key for the user', async () => {
    const tab = await adminTab();
    const other = await e2ee.generateKeyPair();
    server.users.get(USER)!.publicKey = toBase64(other.publicKey);
    await expect(tab.grantAccess(ORG, pendingKeys())).rejects.toBeInstanceOf(tab.OtherKeyError);
    expect(server.requests).not.toContain('POST /key-shares');
  });

  it('sends nothing after a lock', async () => {
    const tab = await adminTab();
    await tab.getWorkspaceKey(ORG);
    server.onRequest((route) => {
      if (route === 'GET /status') tab.clearKeys();
    });
    await expect(tab.grantAccess(ORG, pendingKeys())).rejects.toThrow();
    expect(server.requests).not.toContain('POST /key-shares');
  });
});

describe('a workspace whose key was replaced while this tab had the old one', () => {
  async function rotated() {
    const newKey = await e2ee.generateKey();
    server.rotate({ [USER]: await classicalShare(newKey, admin.keys.publicKey) });
    page = await sealPage(newKey);
  }
  const grants = () => server.bodies.filter(({ route }) => route === 'POST /key-shares');

  it('grants the new key, with the new number', async () => {
    const tab = await adminTab();
    await tab.getWorkspaceKey(ORG);
    await rotated();
    await tab.grantAccess(ORG, pendingKeys());
    expect(grants().map(({ body }) => body.keyEpoch)).toEqual([2]);
    expect(server.share(ORG, MEMBER)?.keyEpoch).toBe(2);
    expect(await memberReads()).toBe(PAGE_TEXT);
  });

  it('seals the grant again when the key changes right before the request', async () => {
    const tab = await adminTab();
    server.onRequest(async (route) => {
      if (route !== 'POST /key-shares') return;
      server.onRequest(null);
      await rotated();
    });
    await tab.grantAccess(ORG, pendingKeys());
    expect(grants().map(({ body }) => body.keyEpoch)).toEqual([1, 2]);
    expect(await memberReads()).toBe(PAGE_TEXT);
  });

  it('grants nothing while the admin has no share of the new key', async () => {
    const tab = await adminTab();
    await tab.getWorkspaceKey(ORG);
    server.rotate({});
    await expect(tab.grantAccess(ORG, pendingKeys())).rejects.toThrow();
    expect(grants()).toEqual([]);
  });
});

describe('a workspace that got a new key after the purge', () => {
  /** Encryption ended and the purge deleted the shares; this tab still holds the old key. */
  async function tabWithPurgedKey() {
    const tab = await adminTab();
    expect(await readPage(tab, page)).toBe(PAGE_TEXT);
    server.shares.clear();
    server.encrypted.delete(ORG);
    return tab;
  }

  /** Someone else enabled encryption again, and gave the admin a share of the new key. */
  async function enabledElsewhere() {
    const newKey = await e2ee.generateKey();
    server.setShare(await classicalShare(newKey, admin.keys.publicKey));
    server.encrypted.add(ORG);
    return sealPage(newKey);
  }

  it('seals with the new key in the tab that enabled it, also after a reload', async () => {
    const tab = await tabWithPurgedKey();
    const { key: old } = (await tab.getWorkspaceKey(ORG))!;
    await tab.enableWithNewKey(ORG);
    expect(old.every((byte) => byte === 0)).toBe(true);
    const { sealed } = await tab.encryptContent('new text', (await tab.getWorkspaceKey(ORG))!);

    const reloaded = await openTab();
    await reloaded.unlock('admin passphrase');
    const { key } = (await reloaded.getWorkspaceKey(ORG))!;
    await expect(reloaded.decryptContent(sealed, key)).resolves.toBe('new text');
  });

  it('drops the old key also when the answer to the enable is lost', async () => {
    const tab = await tabWithPurgedKey();
    const { key: old } = (await tab.getWorkspaceKey(ORG))!;
    server.onRequest((route) => {
      if (route === 'POST /enable') server.cutAt(1, 'answer');
    });
    await expect(tab.enableWithNewKey(ORG)).rejects.toThrow();
    server.onRequest(null);
    server.reconnect();
    expect(server.encrypted.has(ORG)).toBe(true);
    const { key } = (await tab.getWorkspaceKey(ORG))!;
    expect(key).not.toEqual(old);
    expect(key.some((byte) => byte !== 0)).toBe(true);
  });

  it('grants the present key from another tab that still holds the old one', async () => {
    const tab = await tabWithPurgedKey();
    page = await enabledElsewhere();
    await tab.grantAccess(ORG, pendingKeys());
    expect(await memberReads()).toBe(PAGE_TEXT);
  });

  it('grants nothing when the present share cannot be read', async () => {
    const tab = await adminTab();
    await tab.getWorkspaceKey(ORG);
    server.onRequest((route) => {
      if (route === 'GET /key-share') throw new TypeError('Failed to fetch');
    });
    await expect(tab.grantAccess(ORG, pendingKeys())).rejects.toThrow();
    expect(server.requests).not.toContain('POST /key-shares');
  });
});

describe('enableWithNewKey', () => {
  const NEW_ORG = 'org-new';

  it('enables nothing when the server has another X25519 key for the user', async () => {
    const tab = await adminTab();
    // Another person signed in from a second tab: the cookie is theirs, the keys here are not
    server.signIn(MEMBER);
    await expect(tab.enableWithNewKey(NEW_ORG)).rejects.toBeInstanceOf(tab.OtherKeyError);
    expect(server.requests).not.toContain('POST /enable');
  });

  async function readsOwnNewWorkspace() {
    const reloaded = await openTab();
    await reloaded.unlock('admin passphrase');
    return reloaded.readWorkspaceKey(NEW_ORG);
  }

  it('gives an owner with a hybrid key a version 2 share', async () => {
    const tab = await adminTab();
    await tab.upgradeKeyShares([]);
    await expect(tab.enableWithNewKey(NEW_ORG)).resolves.toBe('hybrid');
    expect(server.share(NEW_ORG)!.version).toBe(2);
    await expect(readsOwnNewWorkspace()).resolves.toMatchObject({ kind: 'key' });
  });

  it('gives an owner with no hybrid key a version 1 share, and says so', async () => {
    const tab = await adminTab();
    await expect(tab.enableWithNewKey(NEW_ORG)).resolves.toBe('classical');
    expect(server.share(NEW_ORG)!.version).toBe(1);
    await expect(readsOwnNewWorkspace()).resolves.toMatchObject({ kind: 'key' });
  });

  it('reads the own key again when another tab added a hybrid key', async () => {
    const tab = await adminTab();
    const other = await openTab();
    await other.unlock('admin passphrase');
    let raced = false;
    server.onRequest(async (route) => {
      if (route !== 'POST /enable' || raced) return;
      raced = true;
      await other.upgradeKeyShares([]);
    });
    await expect(tab.enableWithNewKey(NEW_ORG)).resolves.toBe('hybrid');
    expect(server.share(NEW_ORG)!.version).toBe(2);
    server.onRequest(null);
    await expect(readsOwnNewWorkspace()).resolves.toMatchObject({ kind: 'key' });
  });

  it('enables nothing when the stored hybrid key is not the own one', async () => {
    const tab = await adminTab();
    await tab.upgradeKeyShares([]);
    const other = await e2ee.generateHybridKeyPair();
    server.users.get(USER)!.pqPublicKey = toBase64(other.publicKey);
    await expect(tab.enableWithNewKey(NEW_ORG)).rejects.toThrow();
    expect(server.encrypted.has(NEW_ORG)).toBe(false);
  });
});

describe('ownFingerprint', () => {
  it('is the fingerprint that an admin sees for this user, before and after the upgrade', async () => {
    const tab = await adminTab();
    const before = await tab.ownFingerprint();
    const { publicKey } = server.users.get(USER)!;
    expect(before).toBe(await e2ee.keyFingerprint(fromBase64(publicKey), null));

    await tab.upgradeKeyShares([]);
    const after = await tab.ownFingerprint();
    const { pqPublicKey } = server.users.get(USER)!;
    expect(after).toBe(await tab.memberFingerprint({ publicKey, pqPublicKey }));
    expect(after).not.toBe(before);
  });

  // Else the server could show the same false key to the member and to the admin
  it.each(['publicKey', 'pqPublicKey'] as const)(
    'is refused when the server has another %s than the user',
    async (field) => {
      const tab = await adminTab();
      await tab.upgradeKeyShares([]);
      const other =
        field === 'publicKey' ? await e2ee.generateKeyPair() : await e2ee.generateHybridKeyPair();
      server.users.get(USER)![field] = toBase64(other.publicKey);
      await expect(tab.ownFingerprint()).rejects.toBeInstanceOf(tab.OtherKeyError);
    }
  );

  it('is refused when the server hides the hybrid key', async () => {
    const tab = await adminTab();
    await tab.upgradeKeyShares([]);
    server.users.get(USER)!.pqPublicKey = null;
    await expect(tab.ownFingerprint()).rejects.toBeInstanceOf(tab.OtherKeyError);
  });
});
