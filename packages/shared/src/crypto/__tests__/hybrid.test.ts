import { describe, it, expect, beforeAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  encryptForRecipient,
  decryptFromSender,
  generateHybridKeyPair,
  generateKey,
  generateKeyPair,
  keyFingerprint,
  openKeyShare,
  wrapKeyForRecipient,
  type KeyPair,
  type KeyShareKeys,
  type StoredKeyShare,
} from '../index.js';
import { HYBRID_KEY_BYTES, isBase64OfSize } from '../../utils/index.js';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const CONTEXT = { organizationId: 'org-1', userId: 'user-1' };

let classical: KeyPair;
let hybrid: KeyPair;
let keys: KeyShareKeys;
let workspaceKey: Uint8Array;

/** What the server answers for a version 2 share. */
const stored = (share: { encryptedKey: string; kemCiphertext: string }): StoredKeyShare => ({
  version: 2,
  encryptedKey: share.encryptedKey,
  kemCiphertext: share.kemCiphertext,
  nonce: '',
  sharedByPublicKey: '',
});

async function classicalShare(): Promise<StoredKeyShare> {
  const sender = await generateKeyPair();
  const share = await encryptForRecipient(workspaceKey, sender.privateKey, classical.publicKey);
  return {
    version: 1,
    encryptedKey: b64(share.encryptedKey),
    nonce: b64(share.nonce),
    sharedByPublicKey: b64(sender.publicKey),
    kemCiphertext: null,
  };
}

beforeAll(async () => {
  classical = await generateKeyPair();
  hybrid = await generateHybridKeyPair();
  keys = { privateKey: classical.privateKey, pqPrivateKey: hybrid.privateKey };
  workspaceKey = await generateKey();
});

describe('hybrid key shares', () => {
  it('makes a key pair with the X-Wing sizes and the seed as the private key', () => {
    expect(hybrid.publicKey).toHaveLength(HYBRID_KEY_BYTES.PUBLIC_KEY);
    expect(hybrid.privateKey).toHaveLength(HYBRID_KEY_BYTES.PRIVATE_KEY);
  });

  it('wraps a workspace key that the recipient opens', async () => {
    const share = await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT);

    expect(share.version).toBe(2);
    expect(isBase64OfSize(share.encryptedKey, HYBRID_KEY_BYTES.SEALED_WORKSPACE_KEY)).toBe(true);
    expect(isBase64OfSize(share.kemCiphertext, HYBRID_KEY_BYTES.KEM_CIPHERTEXT)).toBe(true);
    expect(share.recipientKeyHash).toBe(
      createHash('sha256').update(hybrid.publicKey).digest('base64')
    );
    expect(await openKeyShare(stored(share), keys, CONTEXT)).toEqual(workspaceKey);
  });

  it('makes another share each time', async () => {
    const one = await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT);
    const two = await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT);
    expect(one.kemCiphertext).not.toBe(two.kemCiphertext);
    expect(one.encryptedKey).not.toBe(two.encryptedKey);
  });

  it('opens the frozen share: the format did not change', async () => {
    const frozen = JSON.parse(
      readFileSync(new URL('./kat/key-share-v2.json', import.meta.url), 'utf8')
    );
    const opened = await openKeyShare(
      stored(frozen),
      { privateKey: classical.privateKey, pqPrivateKey: bytes(frozen.pqPrivateKey) },
      frozen.context
    );
    expect(b64(opened)).toBe(frozen.workspaceKey);
  });

  it.each([
    ['another workspace', { organizationId: 'org-2', userId: 'user-1' }],
    ['another recipient id', { organizationId: 'org-1', userId: 'user-2' }],
    ['a moved border between the ids', { organizationId: 'org-1u', userId: 'ser-1' }],
  ])('does not open for %s', async (_name, context) => {
    const share = await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT);
    await expect(openKeyShare(stored(share), keys, context)).rejects.toThrow();
  });

  it('does not open with the key of another member', async () => {
    const share = await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT);
    const other = await generateHybridKeyPair();
    await expect(
      openKeyShare(stored(share), { ...keys, pqPrivateKey: other.privateKey }, CONTEXT)
    ).rejects.toThrow();
  });

  it.each([
    ['the IV', 'encryptedKey', 0],
    ['the sealed key', 'encryptedKey', 12],
    ['the tag', 'encryptedKey', 59],
    ['the ML-KEM ciphertext', 'kemCiphertext', 0],
    ['the X25519 ciphertext', 'kemCiphertext', 1119],
  ] as const)('does not open with one flipped bit in %s', async (_name, field, at) => {
    const share = stored(await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT));
    const damaged = bytes(share[field]!);
    damaged[at]! ^= 1;
    await expect(
      openKeyShare({ ...share, [field]: b64(damaged) }, keys, CONTEXT)
    ).rejects.toThrow();
  });

  it.each([
    ['a short sealed key', { encryptedKey: 'AAAA' }],
    ['a sealed key that is not base64', { encryptedKey: '!'.repeat(80) }],
    ['no KEM ciphertext', { kemCiphertext: null }],
    ['a short KEM ciphertext', { kemCiphertext: 'AAAA' }],
  ])('refuses %s', async (_name, change) => {
    const share = stored(await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT));
    await expect(openKeyShare({ ...share, ...change }, keys, CONTEXT)).rejects.toThrow(
      'Invalid key share'
    );
  });

  it('refuses a public key of another size, and a public key that is not valid', async () => {
    await expect(wrapKeyForRecipient(workspaceKey, classical.publicKey, CONTEXT)).rejects.toThrow(
      '1216 bytes'
    );
    const invalid = new Uint8Array(HYBRID_KEY_BYTES.PUBLIC_KEY).fill(255);
    await expect(wrapKeyForRecipient(workspaceKey, invalid, CONTEXT)).rejects.toThrow();
  });

  it('refuses to wrap a key that a lock cleared, or one of another size', async () => {
    await expect(
      wrapKeyForRecipient(new Uint8Array(32), hybrid.publicKey, CONTEXT)
    ).rejects.toThrow('was cleared');
    await expect(
      wrapKeyForRecipient(new Uint8Array(16).fill(1), hybrid.publicKey, CONTEXT)
    ).rejects.toThrow('32 bytes');
  });

  it('wraps the right key when a lock clears it during the call', async () => {
    const live = workspaceKey.slice();
    const pending = wrapKeyForRecipient(live, hybrid.publicKey, CONTEXT);
    live.fill(0);
    expect(await openKeyShare(stored(await pending), keys, CONTEXT)).toEqual(workspaceKey);
  });

  it('refuses an empty id in the context', async () => {
    await expect(
      wrapKeyForRecipient(workspaceKey, hybrid.publicKey, { organizationId: '', userId: 'u' })
    ).rejects.toThrow('context');
  });
});

describe('openKeyShare', () => {
  it('still opens a version 1 share, also for a member with no hybrid key', async () => {
    const share = await classicalShare();
    expect(await openKeyShare(share, keys, CONTEXT)).toEqual(workspaceKey);
    expect(
      await openKeyShare(share, { privateKey: classical.privateKey, pqPrivateKey: null }, CONTEXT)
    ).toEqual(workspaceKey);
  });

  it('refuses a version 2 share when there is no hybrid key', async () => {
    const share = stored(await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT));
    await expect(
      openKeyShare(share, { privateKey: classical.privateKey, pqPrivateKey: null }, CONTEXT)
    ).rejects.toThrow('hybrid private key');
  });

  it.each([0, 3, undefined])('throws on the unknown version %s', async (version) => {
    const share = { ...(await classicalShare()), version: version as number };
    await expect(openKeyShare(share, keys, CONTEXT)).rejects.toThrow('Unknown key share version');
  });

  it('never gives an old client a wrong key from a version 2 share', async () => {
    const share = stored(await wrapKeyForRecipient(workspaceKey, hybrid.publicKey, CONTEXT));
    // What release 1.31.1 does with the fields it knows (useEncryption.getWorkspaceKey)
    expect(() =>
      decryptFromSender(
        { nonce: bytes(share.nonce), encryptedKey: bytes(share.encryptedKey) },
        classical.privateKey,
        bytes(share.sharedByPublicKey)
      )
    ).toThrow(/invalid (nonce|publicKey) length/);
  });
});

describe('keyFingerprint', () => {
  it('is six groups of five digits, and depends on both keys', async () => {
    const both = await keyFingerprint(classical.publicKey, hybrid.publicKey);
    expect(both).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(await keyFingerprint(classical.publicKey, hybrid.publicKey)).toBe(both);

    const other = await generateHybridKeyPair();
    expect(await keyFingerprint(classical.publicKey, other.publicKey)).not.toBe(both);
    expect(await keyFingerprint(classical.publicKey, null)).not.toBe(both);
    const otherClassical = await generateKeyPair();
    expect(await keyFingerprint(otherClassical.publicKey, hybrid.publicKey)).not.toBe(both);
  });

  it('is the SHA-256 of the keys, five bytes for each group', async () => {
    const digest = createHash('sha256')
      .update(classical.publicKey)
      .update(hybrid.publicKey)
      .digest();
    const first = String(digest.readUIntBE(0, 5) % 100000).padStart(5, '0');
    expect((await keyFingerprint(classical.publicKey, hybrid.publicKey)).slice(0, 5)).toBe(first);
  });

  it('refuses keys of another size', async () => {
    await expect(keyFingerprint(hybrid.publicKey, null)).rejects.toThrow('32 bytes');
    await expect(keyFingerprint(classical.publicKey, classical.publicKey)).rejects.toThrow(
      '1216 bytes'
    );
  });
});
