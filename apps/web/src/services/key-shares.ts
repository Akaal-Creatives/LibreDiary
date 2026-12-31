/**
 * Workspace key shares: make them in the format that the member can open, and open what the
 * server has. No state and no requests. The formats are in key-share-format.ts of
 * packages/shared.
 */
import type { KeyPair, KeyShareContext, KeyShareKeys } from '@librediary/shared/crypto';
import { KEY_SHARE_VERSION } from '@librediary/shared/utils';
import { fromBase64, sameBytes, toBase64 } from '@/utils/bytes';
import type { KeyShareInput, WorkspaceKeyShare } from './encryption.service';

/** The public keys of a member, as the server has them. */
export interface MemberKeys {
  publicKey: string;
  pqPublicKey: string | null;
}

/** Who makes a version 1 share. Version 2 does not name its maker. */
export interface ShareSender {
  publicKey: string;
  privateKey: Uint8Array;
}

/** The share was made, and the member's own private key does not open it. */
class KeyShareMismatchError extends Error {
  constructor() {
    super('The new key share does not open to the same workspace key');
    this.name = 'KeyShareMismatchError';
  }
}

type StoredFields = Pick<
  WorkspaceKeyShare,
  'version' | 'encryptedKey' | 'nonce' | 'sharedByPublicKey' | 'kemCiphertext' | 'previousShare'
>;

/** Open the version 1 share that an upgrade replaced. */
export async function openPreviousShare(
  previous: NonNullable<WorkspaceKeyShare['previousShare']>,
  keys: KeyShareKeys,
  context: KeyShareContext
): Promise<Uint8Array> {
  const { openKeyShare } = await import('@librediary/shared/crypto');
  return openKeyShare(
    { version: KEY_SHARE_VERSION.CLASSICAL, kemCiphertext: null, ...previous },
    keys,
    context
  );
}

/**
 * Open a share. When a version 2 share is damaged, the version 1 share that it replaced
 * still opens: `fromPrevious` says so.
 * @throws when neither opens, or when this client does not know the version
 */
export async function openStoredShare(
  share: StoredFields,
  keys: KeyShareKeys,
  context: KeyShareContext
): Promise<{ key: Uint8Array; fromPrevious: boolean }> {
  const { openKeyShare } = await import('@librediary/shared/crypto');
  try {
    return { key: await openKeyShare(share, keys, context), fromPrevious: false };
  } catch (error) {
    if (share.version !== KEY_SHARE_VERSION.HYBRID || !share.previousShare) throw error;
    const key = await openPreviousShare(share.previousShare, keys, context);
    return { key, fromPrevious: true };
  }
}

/**
 * Seal a workspace key for a member: version 2 when the member has a hybrid key, else
 * version 1.
 */
export async function sealKeyShare(
  workspaceKey: Uint8Array,
  member: MemberKeys,
  context: KeyShareContext,
  sender: ShareSender
): Promise<KeyShareInput> {
  const { encryptForRecipient, wrapKeyForRecipient } = await import('@librediary/shared/crypto');
  if (member.pqPublicKey) {
    return wrapKeyForRecipient(workspaceKey, fromBase64(member.pqPublicKey), context);
  }
  const box = await encryptForRecipient(
    workspaceKey,
    sender.privateKey,
    fromBase64(member.publicKey)
  );
  return {
    encryptedKey: toBase64(box.encryptedKey),
    nonce: toBase64(box.nonce),
    sharedByPublicKey: sender.publicKey,
  };
}

/**
 * sealKeyShare() for the user's own keys, opened again before it is sent: a share that the
 * user cannot open would lock them out.
 *
 * For version 2 this proves that the public key is the user's own. For version 1 it does so
 * only when `sender` is another key pair: a box that the user's own private key made for ANY
 * public key opens again with that same private key and public key.
 * @throws KeyShareMismatchError, or the error of the open
 */
export async function sealOwnKeyShare(
  workspaceKey: Uint8Array,
  publicKeys: MemberKeys,
  keys: KeyShareKeys,
  context: KeyShareContext,
  sender: ShareSender
): Promise<KeyShareInput> {
  const share = await sealKeyShare(workspaceKey, publicKeys, context, sender);
  const opened = await openStoredShare(
    {
      version: KEY_SHARE_VERSION.CLASSICAL,
      nonce: '',
      sharedByPublicKey: '',
      kemCiphertext: null,
      previousShare: null,
      ...share,
    },
    keys,
    context
  );
  const same = sameBytes(opened.key, workspaceKey);
  opened.key.fill(0);
  if (!same) throw new KeyShareMismatchError();
  return share;
}

/**
 * A new hybrid key pair, and its private key wrapped for the server. The wrapped key was
 * opened again: the server never replaces a hybrid key, so a damaged one would stay.
 */
export async function newHybridKeyPair(
  masterKey: Uint8Array
): Promise<KeyPair & { wrappedPrivateKey: Uint8Array }> {
  const { generateHybridKeyPair, wrapKey, unwrapKey } = await import('@librediary/shared/crypto');
  const pair = await generateHybridKeyPair();
  const wrappedPrivateKey = await wrapKey(pair.privateKey, masterKey);
  const opened = await unwrapKey(wrappedPrivateKey, masterKey);
  const same = sameBytes(opened, pair.privateKey);
  opened.fill(0);
  if (!same) {
    pair.privateKey.fill(0);
    throw new Error('The wrapped hybrid key does not open');
  }
  return { ...pair, wrappedPrivateKey };
}
