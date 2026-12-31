/**
 * Recovery with the recovery key, with real crypto. The server is an in-memory
 * fake that keeps the rules of POST /encryption/recover: the old recovery key
 * hash must match, and the public key is never written.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as e2ee from '@librediary/shared/crypto';

interface Stored {
  publicKey: string;
  encryptedPrivateKey: string;
  keySalt: string;
  keyParams: { memoryLimit: number; opsLimit: number };
  recoveryEncryptedMasterKey: Record<string, unknown>;
  recoverySalt: string;
  recoveryKeyHash: string;
}

interface Share {
  encryptedKey: string;
  nonce: string;
  sharedByPublicKey: string;
}

const server = vi.hoisted(() => ({
  user: null as Stored | null,
  shares: new Map<string, Share>(),
}));

vi.mock('../../services/local-wipe', () => ({ wipeLocalData: vi.fn() }));
vi.mock('../../services/encryption.service', () => ({
  encryptionService: {
    setup: async (input: Stored) => {
      if (server.user) throw new Error('Encryption is already set up for this user');
      server.user = structuredClone(input);
    },
    getData: async () => structuredClone(server.user!),
    recover: async (input: Record<string, unknown>) => {
      const user = server.user;
      if (!user) throw new Error('Encryption is not set up for this user');
      const allowed = [
        'currentRecoveryKeyHash',
        'encryptedPrivateKey',
        'keySalt',
        'keyParams',
        'recoveryEncryptedMasterKey',
        'recoverySalt',
        'recoveryKeyHash',
      ];
      const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
      if (unknown.length > 0) throw new Error(`Unknown fields: ${unknown.join(', ')}`);
      if (input.currentRecoveryKeyHash !== user.recoveryKeyHash) {
        throw new Error('Recovery key does not match');
      }
      const { currentRecoveryKeyHash: _proof, ...rest } = input;
      server.user = { ...user, ...structuredClone(rest) } as Stored;
    },
    getWorkspaceKeyShare: async (orgId: string) => {
      const share = server.shares.get(orgId);
      if (!share) throw new Error('No key share found for this workspace');
      return structuredClone(share);
    },
  },
}));

import { useEncryption } from '../useEncryption';

const ORG = 'org-sealed';
const PAGE_TEXT = '<p>Notes that only members can read</p>';

const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

describe('recoverWithRecoveryKey with real crypto', () => {
  beforeEach(() => {
    server.user = null;
    server.shares.clear();
    useEncryption().clearKeys();
  });

  /** A user with keys, a workspace key shared to them, and one encrypted page. */
  async function encryptedWorkspace() {
    const enc = useEncryption();
    const { recoveryKey } = await enc.setupEncryption('first passphrase');
    const workspaceKey = await e2ee.generateKey();
    const share = await e2ee.encryptForRecipient(
      workspaceKey,
      enc.privateKey.value!,
      unb64(server.user!.publicKey)
    );
    server.shares.set(ORG, {
      encryptedKey: b64(share.encryptedKey),
      nonce: b64(share.nonce),
      sharedByPublicKey: server.user!.publicKey,
    });
    const page = await enc.encryptContent(PAGE_TEXT, workspaceKey);
    enc.clearKeys();
    return { enc, recoveryKey, workspaceKey: Uint8Array.from(workspaceKey), page };
  }

  it('reads a page of the encrypted workspace after recovery and a new unlock', async () => {
    const { enc, recoveryKey, workspaceKey, page } = await encryptedWorkspace();

    const { recoveryKey: newRecoveryKey } = await enc.recoverWithRecoveryKey(
      recoveryKey,
      'second passphrase'
    );
    expect(newRecoveryKey).not.toBe(recoveryKey);

    enc.clearKeys();
    await enc.unlock('second passphrase');
    const key = await enc.getWorkspaceKey(ORG);

    expect(key).toEqual(workspaceKey);
    await expect(enc.decryptContent(page, key!)).resolves.toBe(PAGE_TEXT);
  }, 60_000);

  it('keeps the public key and the key share byte-identical', async () => {
    const { enc, recoveryKey } = await encryptedWorkspace();
    const publicKey = server.user!.publicKey;
    const share = structuredClone(server.shares.get(ORG));
    const wrapped = server.user!.encryptedPrivateKey;

    await enc.recoverWithRecoveryKey(recoveryKey, 'second passphrase');

    expect(server.user!.publicKey).toBe(publicKey);
    expect(server.shares.get(ORG)).toEqual(share);
    expect(server.user!.encryptedPrivateKey).not.toBe(wrapped);
  }, 60_000);

  it('stops the old passphrase and the old recovery key', async () => {
    const { enc, recoveryKey } = await encryptedWorkspace();

    await enc.recoverWithRecoveryKey(recoveryKey, 'second passphrase');
    enc.clearKeys();

    await expect(enc.unlock('first passphrase')).rejects.toThrow();
    expect(enc.isUnlocked.value).toBe(false);
    await expect(enc.recoverWithRecoveryKey(recoveryKey, 'third passphrase')).rejects.toThrow();
    expect(enc.isUnlocked.value).toBe(false);
    await expect(enc.unlock('second passphrase')).resolves.toBeUndefined();
  }, 60_000);
});
