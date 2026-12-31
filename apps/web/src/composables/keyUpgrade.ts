/**
 * The change of a member from classical to hybrid key shares, in the background after an
 * unlock. The member can read at every step: the server keeps the version 1 share until this
 * client opened the version 2 share that the server has.
 */
import { KEY_SHARE_VERSION } from '@librediary/shared/utils';
import { ApiError, isApiError } from '@/services/api';
import {
  encryptionService,
  type KeyShareInput,
  type WorkspaceKeyShare,
} from '@/services/encryption.service';
import {
  newHybridKeyPair,
  openPreviousShare,
  openStoredShare,
  sealOwnKeyShare,
} from '@/services/key-shares';
import { useAuthStore } from '@/stores/auth';
import { sameBytes, toBase64 } from '@/utils/bytes';
import { KeysClearedError, loadHybridKey, withKeys, type BorrowedKeys } from './useEncryption';

/** Reads of one share: replace it and confirm it, and some more for a race with another tab */
const MAX_READS = 5;

/** Give the user a hybrid key. The stored one counts, whoever made it. */
async function addHybridKey(keys: BorrowedKeys): Promise<void> {
  if (!keys.masterKey || !keys.keySalt) throw new Error('A hybrid key needs the master key');
  const pair = await newHybridKeyPair(keys.masterKey);
  // Only the copy from the server is used: this pair may lose against another tab
  pair.privateKey.fill(0);
  keys.check();
  try {
    await encryptionService.addHybridKey({
      pqPublicKey: toBase64(pair.publicKey),
      encryptedPqPrivateKey: toBase64(pair.wrappedPrivateKey),
      keySalt: keys.keySalt,
    });
  } catch (error) {
    if (!isApiError(error, 'HYBRID_KEY_EXISTS')) throw error;
  }
  keys.check();
}

async function ensureHybridKey(keys: BorrowedKeys): Promise<string> {
  const stored = await loadHybridKey(keys);
  if (stored) return stored;
  await addHybridKey(keys);
  const added = await loadHybridKey(keys);
  if (!added) throw new Error('The server did not keep the hybrid key');
  return added;
}

/** The share, or null: the user has no access to this workspace. */
async function readShare(orgId: string): Promise<WorkspaceKeyShare | null> {
  try {
    return await encryptionService.getWorkspaceKeyShare(orgId);
  } catch (error) {
    if (isApiError(error, 'KEY_SHARE_NOT_FOUND')) return null;
    throw error;
  }
}

/** Whether the server took a change of the own share. False: the share is another one now. */
async function isTaken(change: Promise<unknown>): Promise<boolean> {
  try {
    await change;
    return true;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    return false;
  }
}

async function replaceShare(
  share: WorkspaceKeyShare,
  workspaceKey: Uint8Array,
  pqPublicKey: string,
  keys: BorrowedKeys,
  orgId: string
): Promise<void> {
  const next: KeyShareInput = await sealOwnKeyShare(
    workspaceKey,
    { publicKey: '', pqPublicKey },
    keys,
    { organizationId: orgId, userId: keys.userId },
    { publicKey: '', privateKey: keys.privateKey }
  );
  keys.check();
  if (!('version' in next)) throw new Error('The upgrade made a classical key share');
  // Taken or not: the next read tells what the server has
  await isTaken(
    encryptionService.upgradeKeyShare(orgId, { ...next, currentEncryptedKey: share.encryptedKey })
  );
}

/** Whether the replaced share holds another workspace key than the new one. */
async function holdsOtherKey(
  previousShare: NonNullable<WorkspaceKeyShare['previousShare']>,
  workspaceKey: Uint8Array,
  keys: BorrowedKeys,
  orgId: string
): Promise<boolean> {
  let previous: Uint8Array;
  try {
    const context = { organizationId: orgId, userId: keys.userId };
    previous = await openPreviousShare(previousShare, keys, context);
  } catch {
    // It opens nothing: there is nothing to lose with it
    return false;
  }
  const same = sameBytes(previous, workspaceKey);
  previous.fill(0);
  return !same;
}

/** Version 2 opened: delete the replaced share. False: the share is another one now. */
async function confirmShare(
  share: WorkspaceKeyShare,
  workspaceKey: Uint8Array,
  keys: BorrowedKeys,
  orgId: string
): Promise<boolean> {
  if (!share.previousShare) return true;
  if (await holdsOtherKey(share.previousShare, workspaceKey, keys, orgId)) {
    throw new Error('The new key share holds another workspace key');
  }
  keys.check();
  return isTaken(encryptionService.confirmKeyShare(orgId, share.encryptedKey));
}

/** Bring one share to version 2, from whatever state an earlier run or another tab left. */
async function upgradeShare(orgId: string, pqPublicKey: string, keys: BorrowedKeys): Promise<void> {
  const context = { organizationId: orgId, userId: keys.userId };
  for (let read = 0; read < MAX_READS; read++) {
    const share = await readShare(orgId);
    keys.check();
    if (!share) return;
    const isHybrid = share.version === KEY_SHARE_VERSION.HYBRID;
    const { key, fromPrevious } = await openStoredShare(share, keys, context);
    try {
      keys.check();
      if (isHybrid && !fromPrevious) {
        if (await confirmShare(share, key, keys, orgId)) return;
      } else {
        await replaceShare(share, key, pqPublicKey, keys, orgId);
      }
      keys.check();
    } finally {
      key.fill(0);
    }
  }
  throw new Error('The key share changed again and again');
}

/**
 * Bring the user's keys, and the user's own share of each workspace, to the hybrid format.
 * It never rejects: a failure is logged, and the next unlock tries again.
 */
export async function upgradeKeyShares(orgIds: string[]): Promise<void> {
  try {
    await withKeys(async (keys) => {
      const pqPublicKey = await ensureHybridKey(keys);
      for (const orgId of orgIds) {
        try {
          await upgradeShare(orgId, pqPublicKey, keys);
        } catch (error) {
          // After a lock, check() ends the loop here
          keys.check();
          console.error('Failed to upgrade a key share:', error);
        }
      }
    });
  } catch (error) {
    if (error instanceof KeysClearedError) return;
    console.error('Failed to upgrade the encryption keys:', error);
  }
}

/**
 * Start upgradeKeyShares() for every workspace that has key shares. A workspace that is no
 * longer encrypted keeps them for its files. Call it after an unlock, and do not wait.
 */
export function startKeyUpgrade(): void {
  const orgIds = useAuthStore()
    .organizations.filter((org) => org.isEncrypted || org.hasFileKeys)
    .map((org) => org.id);
  void upgradeKeyShares(orgIds);
}
