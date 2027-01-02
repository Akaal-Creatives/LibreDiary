/**
 * How a workspace key share is stored. See key-share-format.ts in packages/shared for the
 * two versions. The server never opens a share.
 */
import { createHash } from 'node:crypto';
import { KEY_SHARE_VERSION } from '@librediary/shared/utils';
import type { Prisma, RetiredKeyShare, WorkspaceKeyShare } from '../../generated/prisma/client.js';

/** A share made with the X25519 key of the recipient. Older clients send no version. */
interface ClassicalShareInput {
  version?: typeof KEY_SHARE_VERSION.CLASSICAL;
  encryptedKey: string;
  nonce: string;
  sharedByPublicKey: string;
}

/** The parts of a version 2 share that a member makes. */
export interface HybridShareFields {
  encryptedKey: string;
  kemCiphertext: string;
  /** SHA-256 of the public key that the client used */
  recipientKeyHash: string;
}

export type KeyShareInput =
  ClassicalShareInput | ({ version: typeof KEY_SHARE_VERSION.HYBRID } & HybridShareFields);

const NO_PREVIOUS_SHARE = {
  previousEncryptedKey: null,
  previousNonce: null,
  previousSharedByPublicKey: null,
} as const;

/** For Prisma `omit`: the kept copy of a replaced share is for its member only. */
export const WITHOUT_PREVIOUS_SHARE = {
  previousEncryptedKey: true,
  previousNonce: true,
  previousSharedByPublicKey: true,
} as const;

/** A share that the recipient cannot open would lock them out. */
export function assertMadeForKey(share: HybridShareFields, pqPublicKey: string | null): void {
  const hash = pqPublicKey
    ? createHash('sha256').update(Buffer.from(pqPublicKey, 'base64')).digest('base64')
    : null;
  if (share.recipientKeyHash !== hash) {
    throw new Error('The key share is not for the stored key');
  }
}

/** The columns of a version 2 share. The fields of version 1 are empty: an old client fails. */
export function hybridShareColumns(share: HybridShareFields) {
  return {
    version: KEY_SHARE_VERSION.HYBRID,
    encryptedKey: share.encryptedKey,
    kemCiphertext: share.kemCiphertext,
    nonce: '',
    sharedByPublicKey: '',
  };
}

/**
 * The columns of a new share for a member, with no kept copy.
 * @throws when the share does not fit the keys that the member has now
 */
export function newShareColumns(share: KeyShareInput, pqPublicKey: string | null) {
  if (share.version === KEY_SHARE_VERSION.HYBRID) {
    assertMadeForKey(share, pqPublicKey);
    return { ...hybridShareColumns(share), ...NO_PREVIOUS_SHARE };
  }
  if (pqPublicKey) throw new Error('Key share version too old');
  return {
    version: KEY_SHARE_VERSION.CLASSICAL,
    encryptedKey: share.encryptedKey,
    nonce: share.nonce,
    sharedByPublicKey: share.sharedByPublicKey,
    kemCiphertext: null,
    ...NO_PREVIOUS_SHARE,
  };
}

/** A member's own share, with the version 1 share that their upgrade replaced. */
export function ownShareView(row: WorkspaceKeyShare | RetiredKeyShare) {
  const { previousEncryptedKey, previousNonce, previousSharedByPublicKey, ...share } = row;
  return {
    ...share,
    previousShare: previousEncryptedKey
      ? {
          encryptedKey: previousEncryptedKey,
          nonce: previousNonce,
          sharedByPublicKey: previousSharedByPublicKey,
        }
      : null,
  };
}

/** Delete the kept copies: the member confirmed the new share, or left the workspace. */
export function dropPreviousShares(
  tx: Prisma.TransactionClient,
  where: Prisma.WorkspaceKeyShareWhereInput
) {
  return tx.workspaceKeyShare.updateMany({ where, data: NO_PREVIOUS_SHARE });
}

/** Delete the shares of older keys: the person left the workspace, and opens nothing there. */
export function dropRetiredShares(
  tx: Prisma.TransactionClient,
  where: Prisma.RetiredKeyShareWhereInput & { userId: string }
) {
  return tx.retiredKeyShare.deleteMany({ where });
}
