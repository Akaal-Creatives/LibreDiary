/**
 * An in-memory key server behind `fetch`, with the rules of apps/server/src/modules/encryption.
 * The services, the requests and the crypto are the real ones. Each tab is its own copy of
 * the modules, so two tabs share nothing but this server.
 */
import { vi } from 'vitest';
import * as e2ee from '@librediary/shared/crypto';
import { E2EE_CLIENT_VERSION, HYBRID_KEY_BYTES, isBase64OfSize } from '@librediary/shared/utils';

export const ORG = 'org-sealed';
export const USER = 'user-1';
export const PAGE_TEXT = '<p>Notes that only members can read</p>';

export const toBase64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

interface StoredKeys {
  publicKey: string;
  encryptedPrivateKey: string;
  pqPublicKey: string | null;
  encryptedPqPrivateKey: string | null;
  keySalt: string;
  keyParams: unknown;
  recoveryEncryptedMasterKey: unknown;
  recoverySalt: string;
  recoveryKeyHash: string;
}

export interface StoredShare {
  version: number;
  /** The number of the workspace key in it. Absent: the first key */
  keyEpoch?: number;
  encryptedKey: string;
  nonce: string;
  sharedByPublicKey: string;
  kemCiphertext: string | null;
  previousShare: { encryptedKey: string; nonce: string; sharedByPublicKey: string } | null;
}

type Body = Record<string, unknown>;

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>
  ) {
    super(code);
  }
}

const sha256 = async (base64: string) =>
  toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64(base64))));

export function fakeKeyServer() {
  const users = new Map<string, StoredKeys>();
  const shares = new Map<string, StoredShare>();
  const members = new Map<string, string[]>();
  const encrypted = new Set<string>();
  /** The number of the present key of a workspace that got a new one */
  const epochs = new Map<string, number>();
  /** Shares of older keys, by workspace, member and number */
  const retired = new Map<string, StoredShare>();
  const epochOf = (org: string) => epochs.get(org) ?? 1;
  /** Every request that arrived, as `METHOD path` with no workspace id */
  const requests: string[] = [];
  const bodies: { route: string; body: Body }[] = [];
  let signedIn = USER;
  let gate: ((route: string) => void | Promise<void>) | null = null;
  let network: { left: number; loses: 'request' | 'answer' } | null = null;

  const shareId = (org: string, user: string) => `${org}/${user}`;

  function keysOf(user: string): StoredKeys {
    const keys = users.get(user);
    if (!keys) throw new Refusal(400, 'ENCRYPTION_NOT_SET_UP');
    return keys;
  }

  async function madeForKey(body: Body, pqPublicKey: string | null) {
    const hash = pqPublicKey ? await sha256(pqPublicKey) : null;
    if (body.recipientKeyHash !== hash) throw new Refusal(409, 'RECIPIENT_KEY_MISMATCH');
  }

  /** The share columns, checked against the keys that the member has now. */
  async function newShare(body: Body, pqPublicKey: string | null): Promise<StoredShare> {
    if (body.version === 2) {
      if (
        !isBase64OfSize(String(body.encryptedKey), HYBRID_KEY_BYTES.SEALED_WORKSPACE_KEY) ||
        !isBase64OfSize(String(body.kemCiphertext), HYBRID_KEY_BYTES.KEM_CIPHERTEXT)
      ) {
        throw new Refusal(400, 'VALIDATION_ERROR');
      }
      await madeForKey(body, pqPublicKey);
      return {
        version: 2,
        encryptedKey: String(body.encryptedKey),
        kemCiphertext: String(body.kemCiphertext),
        nonce: '',
        sharedByPublicKey: '',
        previousShare: null,
      };
    }
    if (!body.encryptedKey || !body.nonce || !body.sharedByPublicKey) {
      throw new Refusal(400, 'VALIDATION_ERROR');
    }
    if (pqPublicKey) throw new Refusal(409, 'KEY_SHARE_VERSION_TOO_OLD');
    return {
      version: 1,
      encryptedKey: String(body.encryptedKey),
      nonce: String(body.nonce),
      sharedByPublicKey: String(body.sharedByPublicKey),
      kemCiphertext: null,
      previousShare: null,
    };
  }

  function ownShare(org: string): StoredShare {
    const share = shares.get(shareId(org, signedIn));
    if (!share) throw new Refusal(404, 'KEY_SHARE_NOT_FOUND');
    return share;
  }

  const routes: Record<string, (body: Body, org: string, query: URLSearchParams) => unknown> = {
    'POST /setup': (body) => {
      if (users.has(signedIn)) throw new Refusal(400, 'ENCRYPTION_ALREADY_SET_UP');
      if (!body.pqPublicKey !== !body.encryptedPqPrivateKey) {
        throw new Refusal(400, 'VALIDATION_ERROR');
      }
      users.set(signedIn, {
        pqPublicKey: null,
        encryptedPqPrivateKey: null,
        ...body,
      } as StoredKeys);
    },
    'GET /status': () => {
      const keys = users.get(signedIn);
      const minClientVersion = server.minClientVersion;
      if (!keys) return { isSetUp: false, minClientVersion };
      const { publicKey, pqPublicKey, keySalt } = keys;
      const keyVersion = pqPublicKey ? 2 : 1;
      return { isSetUp: true, minClientVersion, keyVersion, publicKey, pqPublicKey, keySalt };
    },
    'GET /data': (_body, _org, query) => {
      const version = Number(query.get('clientVersion') ?? 1);
      for (const [id, share] of shares) {
        if (id.endsWith(`/${signedIn}`) && share.version > version) {
          throw new Refusal(409, 'CLIENT_TOO_OLD');
        }
      }
      return users.get(signedIn) ?? Promise.reject(new Refusal(404, 'ENCRYPTION_NOT_SET_UP'));
    },
    'POST /pq-keys': (body) => {
      const keys = keysOf(signedIn);
      if (
        !isBase64OfSize(String(body.pqPublicKey), HYBRID_KEY_BYTES.PUBLIC_KEY) ||
        !isBase64OfSize(String(body.encryptedPqPrivateKey), HYBRID_KEY_BYTES.WRAPPED_PRIVATE_KEY)
      ) {
        throw new Refusal(400, 'VALIDATION_ERROR');
      }
      if (keys.pqPublicKey) throw new Refusal(409, 'HYBRID_KEY_EXISTS');
      if (keys.keySalt !== body.keySalt) throw new Refusal(409, 'PASSPHRASE_CHANGED');
      keys.pqPublicKey = String(body.pqPublicKey);
      keys.encryptedPqPrivateKey = String(body.encryptedPqPrivateKey);
      return { pqPublicKey: keys.pqPublicKey };
    },
    'POST /recover': ({ currentRecoveryKeyHash, ...rest }) => {
      const keys = keysOf(signedIn);
      if ('publicKey' in rest || 'pqPublicKey' in rest) throw new Refusal(400, 'VALIDATION_ERROR');
      if (currentRecoveryKeyHash !== keys.recoveryKeyHash) {
        throw new Refusal(403, 'RECOVERY_KEY_MISMATCH');
      }
      if (keys.pqPublicKey && !rest.encryptedPqPrivateKey) {
        throw new Refusal(409, 'HYBRID_KEY_REQUIRED');
      }
      if (!keys.pqPublicKey && rest.encryptedPqPrivateKey) {
        throw new Refusal(409, 'HYBRID_KEY_NOT_SET_UP');
      }
      Object.assign(keys, rest);
    },
    'GET /key-share': (_body, org, query) => {
      const asked = query.get('keyEpoch');
      const share =
        asked === null || Number(asked) === epochOf(org)
          ? ownShare(org)
          : retired.get(`${shareId(org, signedIn)}/${asked}`);
      if (!share) throw new Refusal(404, 'KEY_SHARE_NOT_FOUND');
      return { ...share, keyEpoch: share.keyEpoch ?? 1, organizationId: org, userId: signedIn };
    },
    'POST /key-share/upgrade': async (body, org) => {
      const share = ownShare(org);
      if (share.encryptedKey !== body.currentEncryptedKey) {
        throw new Refusal(409, 'KEY_SHARE_CHANGED');
      }
      if (share.version === 2 && !share.previousShare) {
        throw new Refusal(409, 'KEY_SHARE_ALREADY_UPGRADED');
      }
      const next = await newShare({ ...body, version: 2 }, keysOf(signedIn).pqPublicKey);
      // By the old values, as the server does: another tab may have come first
      if (shares.get(shareId(org, signedIn)) !== share) throw new Refusal(409, 'KEY_SHARE_CHANGED');
      const { encryptedKey, nonce, sharedByPublicKey } = share;
      shares.set(shareId(org, signedIn), {
        ...next,
        previousShare:
          share.version === 1 ? { encryptedKey, nonce, sharedByPublicKey } : share.previousShare,
      });
    },
    'POST /key-share/confirm': (body, org) => {
      const share = ownShare(org);
      if (share.version !== 2 || share.encryptedKey !== body.encryptedKey) {
        throw new Refusal(409, 'KEY_SHARE_CHANGED');
      }
      shares.set(shareId(org, signedIn), { ...share, previousShare: null });
    },
    'POST /enable': async (body, org) => {
      if (encrypted.has(org)) throw new Refusal(400, 'ALREADY_ENCRYPTED');
      if (body.reuseKey === true) {
        if (!shares.has(shareId(org, signedIn))) throw new Refusal(409, 'WORKSPACE_KEY_NOT_HELD');
      } else {
        const share = await newShare(body, users.get(signedIn)?.pqPublicKey ?? null);
        shares.set(shareId(org, signedIn), share);
      }
      encrypted.add(org);
    },
    'POST /key-shares': async ({ targetUserId, ...body }, org) => {
      const target = String(targetUserId);
      if (body.version !== 2 && users.get(signedIn)?.publicKey !== body.sharedByPublicKey) {
        throw new Refusal(400, 'SENDER_KEY_MISMATCH');
      }
      if ((body.keyEpoch ?? 1) !== epochOf(org)) {
        throw new Refusal(409, 'KEY_EPOCH_OUTDATED', { keyEpoch: epochOf(org) });
      }
      const share = await newShare(body, users.get(target)?.pqPublicKey ?? null);
      share.keyEpoch = epochOf(org);
      if (shares.has(shareId(org, target))) throw new Refusal(409, 'KEY_SHARE_EXISTS');
      shares.set(shareId(org, target), share);
    },
    'GET /key-shares': (_body, org) =>
      (members.get(org) ?? []).flatMap((userId) => {
        const share = shares.get(shareId(org, userId));
        return share ? [{ userId, version: share.version }] : [];
      }),
    'GET /pending-members': (_body, org) =>
      (members.get(org) ?? [])
        .filter((userId) => !shares.has(shareId(org, userId)))
        .map((userId) => {
          const keys = users.get(userId);
          return {
            userId,
            email: `${userId}@example.com`,
            name: userId,
            publicKey: keys?.publicKey ?? null,
            pqPublicKey: keys?.pqPublicKey ?? null,
            hasEncryptionSetup: !!keys,
          };
        }),
  };

  async function handle(input: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input, 'https://server.invalid');
    const path = url.pathname.replace(/^.*\/encryption/, '');
    const [, org = '', rest = path] = /^\/workspace\/([^/]+)(\/.*)$/.exec(path) ?? [];
    const route = `${init.method ?? 'GET'} ${rest}`;
    const offline = () => new TypeError('Failed to fetch');

    if (network && network.left === 0) throw offline();
    if (network?.left === 1 && network.loses === 'request') {
      network.left = 0;
      throw offline();
    }
    await gate?.(route);
    requests.push(route);
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as Body;
    bodies.push({ route, body });

    const answer = await respond(route, body, org, url.searchParams);
    if (network && --network.left === 0) throw offline();
    return answer;
  }

  async function respond(route: string, body: Body, org: string, query: URLSearchParams) {
    const run = routes[route];
    if (!run) throw new Error(`The fake server has no ${route}`);
    try {
      const data = structuredClone(await run(body, org, query)) ?? null;
      return Response.json({ success: true, data });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { status, code, details } = error;
      return Response.json({ success: false, error: { code, message: code, details } }, { status });
    }
  }

  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => handle(input, init));

  const server = {
    users,
    shares,
    members,
    encrypted,
    requests,
    bodies,
    minClientVersion: E2EE_CLIENT_VERSION as number,
    /** The share of a member; the signed-in one when no name is given */
    share: (org = ORG, user = signedIn) => shares.get(shareId(org, user)),
    setShare: (share: StoredShare, org = ORG, user = signedIn) =>
      shares.set(shareId(org, user), share),
    /** The workspace gets a new key. The old shares are kept aside, and `next` takes their place. */
    rotate(next: Record<string, StoredShare>, org = ORG) {
      const old = epochOf(org);
      for (const [id, share] of [...shares]) {
        if (!id.startsWith(`${org}/`)) continue;
        retired.set(`${id}/${old}`, share);
        shares.delete(id);
      }
      epochs.set(org, old + 1);
      for (const [user, share] of Object.entries(next)) {
        shares.set(shareId(org, user), { ...share, keyEpoch: old + 1 });
      }
    },
    signIn: (user: string) => (signedIn = user),
    /** Called before each request is handled; it may wait or change the server */
    onRequest: (next: typeof gate) => (gate = next),
    /** Break the connection for good at request number `count` */
    cutAt: (count: number, loses: 'request' | 'answer') => (network = { left: count, loses }),
    reconnect: () => (network = null),
  };
  return server;
}

export type FakeKeyServer = ReturnType<typeof fakeKeyServer>;

/** A new tab, or a tab after a reload: nothing in memory, the same server. */
export async function openTab(user = USER) {
  vi.resetModules();
  const { setKeyHolder } = await import('@/composables/keyHolder');
  const { useEncryption } = await import('@/composables/useEncryption');
  const { upgradeKeyShares } = await import('@/composables/keyUpgrade');
  setKeyHolder(user);
  return { ...useEncryption(), upgradeKeyShares };
}

export type Tab = Awaited<ReturnType<typeof openTab>>;

/** Text sealed with the workspace key, as a page of the workspace holds it. */
export async function sealPage(workspaceKey: Uint8Array): Promise<string> {
  const sealed = await e2ee.encrypt(new TextEncoder().encode(PAGE_TEXT), workspaceKey);
  return toBase64(e2ee.serialise(sealed));
}

/** What a member of `org` reads of a page, or null with no key. */
export async function readPage(tab: Tab, page: string, org = ORG): Promise<string | null> {
  const key = await tab.getWorkspaceKey(org);
  return key && tab.decryptContent(page, key.key);
}

/** The version 1 share that the earlier release wrote. */
export async function classicalShare(
  workspaceKey: Uint8Array,
  recipientPublicKey: string
): Promise<StoredShare> {
  const sender = await e2ee.generateKeyPair();
  const box = await e2ee.encryptForRecipient(
    workspaceKey,
    sender.privateKey,
    fromBase64(recipientPublicKey)
  );
  return {
    version: 1,
    encryptedKey: toBase64(box.encryptedKey),
    nonce: toBase64(box.nonce),
    sharedByPublicKey: toBase64(sender.publicKey),
    kemCiphertext: null,
    previousShare: null,
  };
}

/** Keys as the earlier release stored them: with no hybrid key. */
export async function oldUserKeys(passphrase: string) {
  const { key: masterKey, salt } = await e2ee.deriveKeyFromPassphrase(passphrase);
  const pair = await e2ee.generateKeyPair();
  const recovery = await e2ee.generateRecoveryKey(masterKey);
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(recovery.recoveryKey)
  );
  const keys: StoredKeys = {
    publicKey: toBase64(pair.publicKey),
    encryptedPrivateKey: toBase64(await e2ee.wrapKey(pair.privateKey, masterKey)),
    pqPublicKey: null,
    encryptedPqPrivateKey: null,
    keySalt: toBase64(salt),
    keyParams: { memoryLimit: 65536, opsLimit: 3 },
    recoveryEncryptedMasterKey: {
      version: recovery.encryptedMasterKey.version,
      iv: toBase64(recovery.encryptedMasterKey.iv),
      ciphertext: toBase64(recovery.encryptedMasterKey.ciphertext),
    },
    recoverySalt: toBase64(recovery.salt),
    recoveryKeyHash: toBase64(new Uint8Array(hash)),
  };
  return { keys, masterKey, privateKey: pair.privateKey, recoveryKey: recovery.recoveryKey };
}
