/**
 * Encryption Service — server-side storage for E2EE key material
 *
 * The server NEVER has access to plaintext keys or content.
 * It stores encrypted key material that only the client can decrypt.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { timingSafeEqual } from 'node:crypto';
import { prisma } from '../../lib/prisma.js';
import {
  CONTENT_FORMAT_ENVELOPE,
  CONTENT_FORMAT_READABLE,
  E2EE_CLIENT_VERSION,
  KEY_SHARE_VERSION,
  isSealedContent,
} from '@librediary/shared/utils';
import type { Prisma } from '../../generated/prisma/client.js';
import { assertReadableWorkspace, CONTENT_FORMAT_ERROR } from '../../utils/content-format.js';
import { EXPIRATION } from '../../utils/tokens.js';
import { FIRST_KEY_EPOCH, KeyEpochError } from '../../utils/key-epoch.js';
import { GRACE_PERIOD_MS } from './constants.js';
import {
  WITHOUT_PREVIOUS_SHARE,
  assertMadeForKey,
  dropPreviousShares,
  hybridShareColumns,
  newShareColumns,
  ownShareView,
  type HybridShareFields,
  type KeyShareInput,
} from './key-share.js';
import {
  INDEX_REMOVAL_TIMEOUT_MS,
  removeOrganizationsFromIndex,
} from '../search/meilisearch.service.js';

/** The enable transaction waits for the search index, so it gets more than the default 5 s. */
const ENABLE_TRANSACTION_OPTIONS = { timeout: INDEX_REMOVAL_TIMEOUT_MS + 5_000 };

const PURGE_BATCH_SIZE = 200;
const PURGE_TIMEOUT_MS = 10 * 60 * 1000;

// =============================================
// Types
// =============================================

interface SetupEncryptionInput {
  userId: string;
  publicKey: string;
  encryptedPrivateKey: string;
  pqPublicKey?: string;
  encryptedPqPrivateKey?: string;
  keySalt: string;
  keyParams: Record<string, unknown>;
  recoveryEncryptedMasterKey?: Record<string, unknown>;
  recoverySalt?: string;
  recoveryKeyHash?: string;
}

interface AddHybridKeyInput {
  pqPublicKey: string;
  encryptedPqPrivateKey: string;
  /** The salt of the master key that wraps the private key */
  keySalt: string;
}

/** A new workspace key for the caller, or the one that the caller's kept share already has. */
export type EnableWorkspaceKey = KeyShareInput | { reuseKey: true };

type EnableWorkspaceEncryptionInput = {
  organizationId: string;
  userId: string;
} & EnableWorkspaceKey;

type ShareWorkspaceKeyInput = {
  organizationId: string;
  userId: string;
  targetUserId: string;
  /** The number of the workspace key in the share. None means 1. */
  keyEpoch?: number;
} & KeyShareInput;

interface UpgradeKeyShareInput extends HybridShareFields {
  organizationId: string;
  userId: string;
  /** The share that the client opened: another one must not be replaced */
  currentEncryptedKey: string;
}

interface UpdateRecoveryKeyInput {
  recoveryEncryptedMasterKey: Record<string, unknown>;
  recoverySalt: string;
  recoveryKeyHash: string;
}

interface RecoverKeysInput {
  /** SHA-256 of the recovery key the user typed; proves they hold it */
  currentRecoveryKeyHash: string;
  encryptedPrivateKey: string;
  /** Needed when the user has a hybrid key, refused when not */
  encryptedPqPrivateKey?: string;
  keySalt: string;
  keyParams: Record<string, unknown>;
  recoveryEncryptedMasterKey: Record<string, unknown>;
  recoverySalt: string;
  recoveryKeyHash: string;
}

interface CreateEncryptionChangeRequestInput {
  organizationId: string;
  requestedById: string;
  type: 'ENABLE' | 'DISABLE';
  verificationCodeHash: string;
  verificationExpiresAt: Date;
}

interface VerifyEncryptionChangeRequestInput {
  organizationId: string;
  type: 'ENABLE' | 'DISABLE';
  codeHash: string;
}

interface DisableWorkspaceEncryptionInput {
  organizationId: string;
  userId: string;
}

interface CancelDisableEncryptionInput {
  organizationId: string;
  userId: string;
}

// =============================================
// User Encryption Setup
// =============================================

/**
 * Store encryption key material for a user.
 * Called once during initial E2EE setup.
 */
export async function setupEncryption(input: SetupEncryptionInput) {
  const existing = await prisma.userEncryption.findUnique({
    where: { userId: input.userId },
  });

  if (existing) {
    throw new Error('Encryption is already set up for this user');
  }

  return prisma.userEncryption.create({
    data: {
      userId: input.userId,
      publicKey: input.publicKey,
      encryptedPrivateKey: input.encryptedPrivateKey,
      pqPublicKey: input.pqPublicKey,
      encryptedPqPrivateKey: input.encryptedPqPrivateKey,
      keySalt: input.keySalt,
      keyParams: input.keyParams as Prisma.InputJsonValue,
      recoveryEncryptedMasterKey: (input.recoveryEncryptedMasterKey ?? undefined) as
        Prisma.InputJsonValue | undefined,
      recoverySalt: input.recoverySalt ?? undefined,
      recoveryKeyHash: input.recoveryKeyHash ?? undefined,
    },
  });
}

/**
 * Give a user the hybrid key pair that they do not have yet. It never replaces a key.
 */
export async function addHybridKey(userId: string, input: AddHybridKeyInput): Promise<void> {
  // One statement. The salt names the master key: a private key wrapped before a recovery
  // in another tab would not open with the new passphrase
  const { count } = await prisma.userEncryption.updateMany({
    where: { userId, keySalt: input.keySalt, pqPublicKey: null },
    data: {
      pqPublicKey: input.pqPublicKey,
      encryptedPqPrivateKey: input.encryptedPqPrivateKey,
    },
  });
  if (count === 1) return;

  const existing = await prisma.userEncryption.findUnique({ where: { userId } });
  if (!existing) throw new Error('Encryption is not set up for this user');
  if (existing.pqPublicKey) throw new Error('Hybrid key already exists');
  throw new Error('Passphrase changed');
}

const keyVersionOf = (keys: { pqPublicKey: string | null }) =>
  keys.pqPublicKey ? KEY_SHARE_VERSION.HYBRID : KEY_SHARE_VERSION.CLASSICAL;

/**
 * Get encryption status for a user (public info only).
 */
export async function getEncryptionStatus(userId: string) {
  const record = await prisma.userEncryption.findUnique({
    where: { userId },
  });

  if (!record) {
    return { isSetUp: false, minClientVersion: E2EE_CLIENT_VERSION };
  }

  return {
    isSetUp: true,
    minClientVersion: E2EE_CLIENT_VERSION,
    keyVersion: keyVersionOf(record),
    publicKey: record.publicKey,
    pqPublicKey: record.pqPublicKey,
    keySalt: record.keySalt,
    keyParams: record.keyParams,
    hasRecoveryKey: record.recoveryKeyHash !== null,
    createdAt: record.createdAt,
  };
}

/**
 * Get full encryption data for a user (needed for key derivation on client).
 *
 * Refused when the user has a share that this client cannot open: releases before
 * version 2 would unlock, fail to open the share, and tell the user "no access".
 */
export async function getEncryptionData(userId: string, clientVersion: number) {
  const record = await prisma.userEncryption.findUnique({
    where: { userId },
  });
  if (!record) return null;

  const tooNew = await prisma.workspaceKeyShare.count({
    where: { userId, version: { gt: clientVersion } },
  });
  if (tooNew > 0) throw new Error('Client too old');

  return { ...record, keyVersion: keyVersionOf(record) };
}

/**
 * Update recovery key data (e.g. after generating a new recovery key).
 */
export async function updateRecoveryKey(userId: string, input: UpdateRecoveryKeyInput) {
  const existing = await prisma.userEncryption.findUnique({
    where: { userId },
  });

  if (!existing) {
    throw new Error('Encryption is not set up for this user');
  }

  return prisma.userEncryption.update({
    where: { userId },
    data: {
      recoveryEncryptedMasterKey: input.recoveryEncryptedMasterKey as Prisma.InputJsonValue,
      recoverySalt: input.recoverySalt,
      recoveryKeyHash: input.recoveryKeyHash,
    },
  });
}

/**
 * Replace a user's passphrase-wrapped key material after recovery.
 * The client rewraps the SAME private key under a new passphrase, so the
 * public key, and every workspace key share sealed to it, stays valid.
 * The public key is never written here.
 *
 * Both private keys change together: one left under the old master key could not be opened
 * with the new passphrase.
 */
export async function recoverKeys(userId: string, input: RecoverKeysInput): Promise<void> {
  const existing = await prisma.userEncryption.findUnique({ where: { userId } });
  if (!existing) {
    throw new Error('Encryption is not set up for this user');
  }
  if (
    !existing.recoveryKeyHash ||
    !hashesMatch(existing.recoveryKeyHash, input.currentRecoveryKeyHash)
  ) {
    throw new Error('Recovery key does not match');
  }

  if (existing.pqPublicKey && !input.encryptedPqPrivateKey) throw new Error('Hybrid key required');
  if (!existing.pqPublicKey && input.encryptedPqPrivateKey) {
    throw new Error('Hybrid key is not set up');
  }

  // Matching on the old hash makes the swap atomic: a racing recovery finds no row. On the
  // hybrid key too: another tab may have added it since the read
  const result = await prisma.userEncryption.updateMany({
    where: {
      userId,
      recoveryKeyHash: existing.recoveryKeyHash,
      pqPublicKey: existing.pqPublicKey,
    },
    data: {
      encryptedPrivateKey: input.encryptedPrivateKey,
      encryptedPqPrivateKey: input.encryptedPqPrivateKey,
      keySalt: input.keySalt,
      keyParams: input.keyParams as Prisma.InputJsonValue,
      recoveryEncryptedMasterKey: input.recoveryEncryptedMasterKey as Prisma.InputJsonValue,
      recoverySalt: input.recoverySalt,
      recoveryKeyHash: input.recoveryKeyHash,
    },
  });
  if (result.count !== 1) {
    const current = await prisma.userEncryption.findUnique({ where: { userId } });
    if (current?.pqPublicKey && !existing.pqPublicKey) throw new Error('Hybrid key required');
    throw new Error('Recovery key does not match');
  }
}

function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// =============================================
// Workspace Encryption
// =============================================

/**
 * Give an organisation that is being encrypted its key. A key that still opens something
 * (a file, or text in the grace period) is never replaced: what it sealed would be lost.
 * Call it with the row of the organisation locked.
 */
async function setWorkspaceKey(
  tx: Prisma.TransactionClient,
  organizationId: string,
  { inGracePeriod, keyEpoch }: { inGracePeriod: boolean; keyEpoch: number },
  input: EnableWorkspaceEncryptionInput
): Promise<void> {
  if ('reuseKey' in input) {
    const held = await tx.workspaceKeyShare.count({
      where: { organizationId, userId: input.userId },
    });
    if (held === 0) throw new Error('You do not hold the key of this workspace');
    return;
  }

  const kept = await tx.workspaceKeyShare.count({ where: { organizationId } });
  if (kept > 0 && (inGracePeriod || (await tx.file.count({ where: { organizationId } })) > 0)) {
    throw new Error('Workspace key exists');
  }
  const caller = await tx.userEncryption.findUnique({ where: { userId: input.userId } });
  const columns = newShareColumns(input, caller?.pqPublicKey ?? null);

  // Shares that open nothing any more must not stand beside the new key
  await tx.workspaceKeyShare.deleteMany({ where: { organizationId } });
  await tx.workspaceKeyShare.create({
    data: { organizationId, userId: input.userId, keyEpoch, ...columns },
  });
}

/**
 * Enable E2EE on an organisation and store the owner's key share, or go on with the kept one.
 * A workspace with data also requires the caller's own verified ENABLE request,
 * which this call uses up.
 */
export async function enableWorkspaceEncryption(input: EnableWorkspaceEncryptionInput) {
  const org = await prisma.organization.findUnique({
    where: { id: input.organizationId },
  });

  if (!org) {
    throw new Error('Organisation not found');
  }

  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: input.organizationId,
        userId: input.userId,
      },
    },
  });

  if (!membership || (membership.role !== 'OWNER' && membership.role !== 'ADMIN')) {
    throw new Error('Only owners and admins can enable encryption');
  }

  if (org.isEncrypted) {
    throw new Error('Workspace is already encrypted');
  }

  const needsVerification = await hasWorkspaceData(input.organizationId);

  return prisma.$transaction(async (tx) => {
    if (needsVerification) {
      // One statement, so that one code cannot enable twice. The age limit stops
      // an old verified request from standing in for a new one.
      const { count } = await tx.encryptionChangeRequest.updateMany({
        where: {
          organizationId: input.organizationId,
          requestedById: input.userId,
          type: 'ENABLE',
          status: 'VERIFIED',
          updatedAt: { gt: new Date(Date.now() - EXPIRATION.OTP) },
        },
        data: { status: 'COMPLETED' },
      });

      if (count === 0) {
        throw new Error('Verified enable request required');
      }
    }

    // By the old value: a second enable at the same time must not replace the key of the first
    const [lockedOrg] = await tx.organization.updateManyAndReturn({
      where: { id: input.organizationId, isEncrypted: false },
      data: { isEncrypted: true, hasFileKeys: true },
    });
    if (!lockedOrg) throw new Error('Workspace is already encrypted');

    // The server keeps no readable copy of a page of an encrypted workspace, also
    // not of a page in the trash (LD-20.1)
    await tx.page.updateMany({
      where: { organizationId: input.organizationId },
      data: { plainContent: null },
    });

    const state = {
      inGracePeriod: lockedOrg.encryptionDisabledAt !== null,
      keyEpoch: lockedOrg.keyEpoch,
    };
    await setWorkspaceKey(tx, input.organizationId, state, input);
    // Encrypted again: no purge is due any more
    const updatedOrg = await tx.organization.update({
      where: { id: input.organizationId },
      data: { encryptionDisabledAt: null },
    });

    // Last: when the index keeps the text, the enable is rolled back and can be repeated
    await removeOrganizationsFromIndex([input.organizationId]);

    return updatedOrg;
  }, ENABLE_TRANSACTION_OPTIONS);
}

/**
 * Hold the key number of a workspace until the transaction ends. A share with an old key that
 * is stored as the present one would lock its member out, and the server cannot see which key
 * a share holds.
 * @throws KeyEpochError when the client has another key than the present one
 */
async function lockKeyEpoch(
  tx: Prisma.TransactionClient,
  organizationId: string,
  named: number | undefined
): Promise<number> {
  const [org] = await tx.$queryRaw<{ keyEpoch: number }[]>`
    SELECT "keyEpoch" FROM "Organization"
    WHERE "id" = ${organizationId} AND "isEncrypted"
    FOR SHARE`;
  if (!org) throw new Error('Workspace is not encrypted');
  if ((named ?? FIRST_KEY_EPOCH) !== org.keyEpoch) throw new KeyEpochError(org.keyEpoch);
  return org.keyEpoch;
}

/**
 * Share a workspace key with a collaborator.
 * The key is encrypted for the target user's hybrid key, or for the X25519 key of a user who
 * has no hybrid key yet.
 *
 * An existing share is replaced only when the target's keypair is newer than the
 * share, because the target can then no longer open it.
 * @throws KeyEpochError
 */
export async function shareWorkspaceKey(input: ShareWorkspaceKeyInput) {
  const org = await prisma.organization.findUnique({
    where: { id: input.organizationId },
  });

  if (!org || !org.isEncrypted) {
    throw new Error('Workspace is not encrypted');
  }

  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: input.organizationId,
        userId: input.targetUserId,
      },
    },
  });

  if (!membership) {
    throw new Error('Target user is not a member of this organisation');
  }

  const sender = await prisma.userEncryption.findUnique({
    where: { userId: input.userId },
  });

  if (
    !sender ||
    (input.version !== KEY_SHARE_VERSION.HYBRID && sender.publicKey !== input.sharedByPublicKey)
  ) {
    throw new Error('Sender public key does not match your own');
  }

  const target = await prisma.userEncryption.findUnique({
    where: { userId: input.targetUserId },
  });
  const data = newShareColumns(input, target?.pqPublicKey ?? null);

  const where = {
    organizationId_userId: {
      organizationId: input.organizationId,
      userId: input.targetUserId,
    },
  };

  try {
    return await prisma.$transaction(async (tx) => {
      const keyEpoch = await lockKeyEpoch(tx, input.organizationId, input.keyEpoch);
      // Only the first key may stand in a classical share
      if (keyEpoch !== FIRST_KEY_EPOCH && data.version === KEY_SHARE_VERSION.CLASSICAL) {
        throw new Error('Hybrid key required');
      }
      const existing = await tx.workspaceKeyShare.findUnique({ where });
      if (!existing) {
        return tx.workspaceKeyShare.create({
          data: {
            organizationId: input.organizationId,
            userId: input.targetUserId,
            keyEpoch,
            ...data,
          },
          omit: WITHOUT_PREVIOUS_SHARE,
        });
      }
      // createdAt, not updatedAt: a new recovery key moves updatedAt only
      if (!target || target.createdAt <= existing.updatedAt) {
        throw new Error('Key share already exists');
      }
      return tx.workspaceKeyShare.update({
        where,
        data: { ...data, keyEpoch },
        omit: WITHOUT_PREVIOUS_SHARE,
      });
    });
  } catch (error) {
    // Another grant for the same member won the race
    if ((error as { code?: unknown }).code === 'P2002') {
      throw new Error('Key share already exists', { cause: error });
    }
    throw error;
  }
}

/**
 * Get a user's key share for a workspace: of the present key, or of the key with that number.
 * Content that was sealed with an older key is opened with the older share.
 */
export async function getWorkspaceKeyShare(
  organizationId: string,
  userId: string,
  keyEpoch?: number
) {
  const share = await prisma.workspaceKeyShare.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
  });
  if (keyEpoch === undefined || share?.keyEpoch === keyEpoch) return share && ownShareView(share);

  const retired = await prisma.retiredKeyShare.findUnique({
    where: { organizationId_userId_keyEpoch: { organizationId, userId, keyEpoch } },
  });
  return retired && ownShareView(retired);
}

/**
 * Replace the caller's own version 1 share with a version 2 share of the same workspace key.
 * The old share stays on the row until confirmKeyShare(). A version 2 share that was not
 * confirmed can be replaced too: it may be damaged.
 */
export async function upgradeKeyShare(input: UpgradeKeyShareInput): Promise<void> {
  const { organizationId, userId, currentEncryptedKey } = input;
  const existing = await prisma.workspaceKeyShare.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
  });
  if (!existing) throw new Error('No key share');
  if (existing.encryptedKey !== currentEncryptedKey) throw new Error('Key share changed');

  const isClassical = existing.version === KEY_SHARE_VERSION.CLASSICAL;
  if (!isClassical && !existing.previousEncryptedKey) {
    throw new Error('Key share already upgraded');
  }

  const keys = await prisma.userEncryption.findUnique({ where: { userId } });
  assertMadeForKey(input, keys?.pqPublicKey ?? null);

  const count = await prisma.$transaction(async (tx) => {
    // No copy may stay for a member who leaves now. The lock waits for a removal that is not
    // committed, and a removal waits for this transaction and then deletes the copy. A
    // condition on the membership in the update would not do: PostgreSQL does not read it
    // again after a wait for the share. Order of the locks: membership, then share, as in
    // deleteMembership() and permanentlyDeleteUser()
    const membership = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "OrganizationMember"
      WHERE "organizationId" = ${organizationId} AND "userId" = ${userId}
      FOR KEY SHARE`;
    if (membership.length === 0) return 0;

    // By the old values: a new workspace key, another tab or a confirmation may have come first
    const updated = await tx.workspaceKeyShare.updateMany({
      where: {
        organizationId,
        userId,
        version: existing.version,
        encryptedKey: currentEncryptedKey,
        previousEncryptedKey: existing.previousEncryptedKey,
      },
      data: {
        ...hybridShareColumns(input),
        ...(isClassical && {
          previousEncryptedKey: existing.encryptedKey,
          previousNonce: existing.nonce,
          previousSharedByPublicKey: existing.sharedByPublicKey,
        }),
      },
    });
    return updated.count;
  });
  if (count !== 1) throw new Error('Key share changed');
}

/** The member opened this version 2 share: delete the version 1 share that it replaced. */
export async function confirmKeyShare(
  organizationId: string,
  userId: string,
  encryptedKey: string
): Promise<void> {
  const { count } = await dropPreviousShares(prisma, {
    organizationId,
    userId,
    version: KEY_SHARE_VERSION.HYBRID,
    encryptedKey,
  });
  if (count === 1) return;
  const held = await prisma.workspaceKeyShare.count({ where: { organizationId, userId } });
  throw new Error(held === 0 ? 'No key share' : 'Key share changed');
}

/**
 * List the key shares of the members of a workspace. A person who left keeps a row, but
 * has no access and is not listed.
 */
export async function listWorkspaceKeyShares(organizationId: string) {
  return prisma.workspaceKeyShare.findMany({
    where: { organizationId, user: { memberships: { some: { organizationId } } } },
    omit: WITHOUT_PREVIOUS_SHARE,
  });
}

// =============================================
// Workspace Data Check
// =============================================

/**
 * Check whether a workspace has any actual data (pages with content or databases with rows).
 */
export async function hasWorkspaceData(organizationId: string): Promise<boolean> {
  const pageCount = await prisma.page.count({
    where: {
      organizationId,
      OR: [{ htmlContent: { not: null } }, { yjsState: { not: null } }],
    },
  });

  if (pageCount > 0) return true;

  const databases = await prisma.database.findMany({
    where: { organizationId },
    select: { id: true },
  });

  if (databases.length === 0) return false;

  const rowCount = await prisma.databaseRow.count({
    where: {
      databaseId: { in: databases.map((db) => db.id) },
    },
  });

  return rowCount > 0;
}

// =============================================
// Encryption Change Requests (OTP verification)
// =============================================

/**
 * Create a new encryption change request (enable/disable).
 * Cancels any existing pending requests for the same org+type.
 */
export async function createEncryptionChangeRequest(input: CreateEncryptionChangeRequestInput) {
  // The disable would be refused: send no code for it
  if (input.type === 'DISABLE') await assertReadableWorkspace(input.organizationId);

  // Cancel any existing pending/verified requests for the same org+type
  await prisma.encryptionChangeRequest.updateMany({
    where: {
      organizationId: input.organizationId,
      type: input.type,
      status: { in: ['PENDING_VERIFICATION', 'VERIFIED'] },
    },
    data: { status: 'CANCELLED' },
  });

  return prisma.encryptionChangeRequest.create({
    data: {
      organizationId: input.organizationId,
      requestedById: input.requestedById,
      type: input.type,
      verificationCodeHash: input.verificationCodeHash,
      verificationExpiresAt: input.verificationExpiresAt,
    },
  });
}

/**
 * Verify an encryption change request using the hashed OTP code.
 */
export async function verifyEncryptionChangeRequest(input: VerifyEncryptionChangeRequestInput) {
  const request = await prisma.encryptionChangeRequest.findFirst({
    where: {
      organizationId: input.organizationId,
      type: input.type,
      status: 'PENDING_VERIFICATION',
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!request) {
    throw new Error('No pending verification request found');
  }

  if (new Date() > request.verificationExpiresAt) {
    throw new Error('Verification code has expired');
  }

  if (request.verificationCodeHash !== input.codeHash) {
    throw new Error('Invalid verification code');
  }

  return prisma.encryptionChangeRequest.update({
    where: { id: request.id },
    data: { status: 'VERIFIED' },
  });
}

// =============================================
// Disable Workspace Encryption
// =============================================

/**
 * Disable E2EE on an organisation. Requires a verified DISABLE change request.
 * Sets a grace period — encrypted data is not purged immediately.
 * Refused for a workspace with envelope documents: the server cannot open its pages, so
 * they would be lost.
 */
export async function disableWorkspaceEncryption(input: DisableWorkspaceEncryptionInput) {
  const org = await prisma.organization.findUnique({
    where: { id: input.organizationId },
  });

  if (!org) {
    throw new Error('Organisation not found');
  }

  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: input.organizationId,
        userId: input.userId,
      },
    },
  });

  if (!membership || (membership.role !== 'OWNER' && membership.role !== 'ADMIN')) {
    throw new Error('Only owners and admins can disable encryption');
  }

  if (!org.isEncrypted) {
    throw new Error('Workspace is not encrypted');
  }
  if (org.contentFormat === CONTENT_FORMAT_ENVELOPE) throw new Error(CONTENT_FORMAT_ERROR.code);

  // Require a verified disable request
  const verifiedRequest = await prisma.encryptionChangeRequest.findFirst({
    where: {
      organizationId: input.organizationId,
      type: 'DISABLE',
      status: 'VERIFIED',
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!verifiedRequest) {
    throw new Error('Verified disable request required');
  }

  return prisma.$transaction(async (tx) => {
    const updatedOrg = await tx.organization.update({
      where: { id: input.organizationId },
      data: {
        isEncrypted: false,
        encryptionDisabledAt: new Date(),
      },
    });
    // The update holds the row: a change of the format since the check above rolls it back
    if (updatedOrg.contentFormat === CONTENT_FORMAT_ENVELOPE) {
      throw new Error(CONTENT_FORMAT_ERROR.code);
    }

    await tx.encryptionChangeRequest.update({
      where: { id: verifiedRequest.id },
      data: {
        status: 'COMPLETED',
        scheduledPurgeAt: new Date(Date.now() + GRACE_PERIOD_MS),
      },
    });

    return updatedOrg;
  });
}

/**
 * Cancel a pending disable — re-enable encryption during grace period.
 */
export async function cancelDisableEncryption(input: CancelDisableEncryptionInput) {
  const org = await prisma.organization.findUnique({
    where: { id: input.organizationId },
  });

  if (!org) {
    throw new Error('Organisation not found');
  }

  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: input.organizationId,
        userId: input.userId,
      },
    },
  });

  if (!membership || (membership.role !== 'OWNER' && membership.role !== 'ADMIN')) {
    throw new Error('Only owners and admins can manage encryption');
  }

  if (!org.encryptionDisabledAt) {
    throw new Error('Workspace is not in encryption grace period');
  }

  // One statement: a purge may have ended the grace period since the read above
  const [updated] = await prisma.organization.updateManyAndReturn({
    where: { id: input.organizationId, isEncrypted: false, encryptionDisabledAt: { not: null } },
    data: {
      isEncrypted: true,
      encryptionDisabledAt: null,
    },
  });

  if (!updated) {
    throw new Error('Workspace is not in encryption grace period');
  }

  return updated;
}

// =============================================
// Data Purge (after grace period)
// =============================================

/**
 * Get organisation members who do not have a workspace key share.
 * Used to identify members who need to be granted encryption access.
 */
export async function getMembersWithoutKeyShare(organizationId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, isEncrypted: true },
  });

  if (!org || !org.isEncrypted) {
    throw new Error('Organisation is not encrypted');
  }

  // Get all members with their user info and encryption setup
  const members = await prisma.organizationMember.findMany({
    where: { organizationId },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          name: true,
          encryption: {
            select: { publicKey: true, pqPublicKey: true },
          },
        },
      },
    },
  });

  // Get existing key shares for this workspace
  const keyShares = await prisma.workspaceKeyShare.findMany({
    where: { organizationId },
    select: { userId: true },
  });

  const usersWithShares = new Set(keyShares.map((ks) => ks.userId));

  // Return members without key shares
  return members
    .filter((m) => !usersWithShares.has(m.userId))
    .map((m) => ({
      userId: m.userId,
      email: m.user.email,
      name: m.user.name,
      publicKey: m.user.encryption?.publicKey ?? null,
      pqPublicKey: m.user.encryption?.pqPublicKey ?? null,
      hasEncryptionSetup: !!m.user.encryption,
    }));
}

/**
 * Null the page text that is ciphertext. Readable text stays, and so does
 * yjsState: the server can always open it, and it also holds canvases and
 * annotations.
 */
async function purgeSealedPageText(tx: Prisma.TransactionClient, organizationId: string) {
  let afterId: string | undefined;

  for (;;) {
    const pages = await tx.page.findMany({
      where: {
        organizationId,
        ...(afterId !== undefined && { id: { gt: afterId } }),
        htmlContent: { not: null },
      },
      select: { id: true, htmlContent: true, plainContent: true, contentRevision: true },
      orderBy: { id: 'asc' },
      take: PURGE_BATCH_SIZE,
    });

    for (const { id, htmlContent, plainContent, contentRevision } of pages) {
      const sealedBody = htmlContent !== null && isSealedContent(htmlContent);
      if (!sealedBody) continue;
      // Without a sealed body, a plain text of this form is one long word
      const sealedPlain = plainContent !== null && isSealedContent(plainContent);

      // A save made since the read must survive. A save of the body moves
      // contentRevision; a collaboration save moves plainContent only
      await tx.page.updateMany({
        where: { id, organizationId, contentRevision, ...(sealedPlain && { plainContent }) },
        data: {
          htmlContent: null,
          htmlFromYjs: false,
          contentRevision: { increment: 1 },
          ...(sealedPlain && { plainContent: null }),
        },
      });
    }

    if (pages.length < PURGE_BATCH_SIZE) return;
    afterId = pages[pages.length - 1]?.id;
  }
}

/**
 * Purge encrypted data after the 7-day grace period: null the ciphertext, and delete the
 * key shares unless the workspace has files. Returns false, and changes nothing, when the workspace is
 * no longer due (encryption was re-enabled, or a new grace period began).
 */
export async function purgeEncryptedData(organizationId: string): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      // The scheduler's list can be out of date: check again before any delete
      const { count } = await tx.organization.updateMany({
        where: {
          id: organizationId,
          isEncrypted: false,
          encryptionDisabledAt: { lte: new Date(Date.now() - GRACE_PERIOD_MS) },
          // The server cannot make a page again from an envelope document
          contentFormat: CONTENT_FORMAT_READABLE,
        },
        data: { encryptionDisabledAt: null },
      });
      if (count === 0) return false;

      // Files stay, and only these keys open the sealed ones. Any file counts: one in the
      // old form of a database cell is sealed with File.encrypted false
      await tx.workspaceKeyShare.deleteMany({
        where: { organizationId, organization: { files: { none: {} } } },
      });
      const kept = await tx.workspaceKeyShare.count({ where: { organizationId } });
      await tx.organization.update({
        where: { id: organizationId },
        data: { hasFileKeys: kept > 0 },
      });

      await purgeSealedPageText(tx, organizationId);

      // Saved and incoming copies that are ciphertext cannot be read any more. A copy
      // the server can read (plain text, or Yjs state under the server's own key) stays,
      // as readable page text does above
      await tx.pageContentBackup.deleteMany({
        where: {
          organizationId,
          payloadFormat: { in: ['HTML_ENVELOPE', 'YJS_CLIENT_ENCRYPTED'] },
        },
      });

      // No page of a workspace without encryption keeps a sync state or a lineage that a
      // client of the encrypted time holds. A new revision refuses a save made from the old
      // state. Where the saved text was ciphertext it is null now, and the page is made
      // again from its Yjs state when a member opens it
      await tx.page.updateMany({
        where: { organizationId, syncState: { not: 'LEGACY' } },
        data: { syncState: 'LEGACY', yjsLineage: null, contentRevision: { increment: 1 } },
      });

      // A template made from an encrypted page holds ciphertext too
      const templates = await tx.template.findMany({
        where: { organizationId, htmlContent: { not: null } },
        select: { id: true, htmlContent: true },
      });
      for (const { id, htmlContent } of templates) {
        if (htmlContent === null || !isSealedContent(htmlContent)) continue;
        // By the old value too: a change made since the read must survive
        await tx.template.updateMany({
          where: { id, organizationId, htmlContent },
          data: { htmlContent: null },
        });
      }

      // So do versions of encrypted pages
      const versions = await tx.pageVersion.findMany({
        where: { page: { organizationId }, htmlContent: { not: null } },
        select: { id: true, htmlContent: true },
      });
      for (const { id, htmlContent } of versions) {
        if (htmlContent === null || !isSealedContent(htmlContent)) continue;
        await tx.pageVersion.updateMany({
          where: { id, htmlContent },
          data: { htmlContent: null },
        });
      }

      return true;
    },
    { timeout: PURGE_TIMEOUT_MS }
  );
}
