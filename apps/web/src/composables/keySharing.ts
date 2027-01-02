/**
 * Give out workspace keys: to a member, and to the owner of a workspace that is being
 * encrypted. And the fingerprint of a member's keys, for two people to compare.
 */
import { isApiError } from '@/services/api';
import { encryptionService } from '@/services/encryption.service';
import { sealKeyShare, sealOwnKeyShare, type MemberKeys } from '@/services/key-shares';
import { fromBase64, toBase64 } from '@/utils/bytes';
import {
  KeysClearedError,
  dropWorkspaceKey,
  loadHybridKey,
  useEncryption,
  withKeys,
  type BorrowedKeys,
} from './useEncryption';
import { sealAndSend } from './useWorkspaceCipher';

/** The server names public keys for this user that are not the user's own. */
export class OtherKeyError extends Error {
  constructor() {
    super('The public keys on the server are not the keys of this user');
    this.name = 'OtherKeyError';
  }
}

/** The keys of the member are not the ones that the share was made for: read them again. */
export function isKeyChange(error: unknown): boolean {
  return isApiError(error, 'KEY_SHARE_VERSION_TOO_OLD', 'RECIPIENT_KEY_MISMATCH');
}

/** The keys that the server has for the user. They are not checked here. */
async function ownPublicKeys(): Promise<MemberKeys> {
  const { publicKey, pqPublicKey } = await encryptionService.getStatus();
  if (!publicKey) throw new Error('Encryption is not set up for this user');
  return { publicKey, pqPublicKey: pqPublicKey ?? null };
}

/**
 * Whether these public keys, from the server, belong to the private keys in memory. They do
 * not when another person signed in from a second tab: the session is theirs then.
 * @throws OtherKeyError
 */
async function assertOwnKeys(publicKeys: MemberKeys, keys: BorrowedKeys): Promise<void> {
  const { generateKey, generateKeyPair } = await import('@librediary/shared/crypto');
  const context = { organizationId: 'own-key-check', userId: keys.userId };
  const secret = await generateKey();
  // From another key pair: a box made with the user's own private key opens with that key,
  // whatever the public key is
  const sender = await generateKeyPair();
  const from = { publicKey: toBase64(sender.publicKey), privateKey: sender.privateKey };
  const { publicKey, pqPublicKey } = publicKeys;
  try {
    await sealOwnKeyShare(secret, { publicKey, pqPublicKey: null }, keys, context, from);
    if (pqPublicKey) await sealOwnKeyShare(secret, publicKeys, keys, context, from);
  } catch (error) {
    console.error('The own public keys did not pass the check:', error);
    throw new OtherKeyError();
  }
}

/**
 * Share the workspace key with a member, sealed to exactly these keys.
 * @throws an error for which isKeyChange() is true when the member has other keys now, and
 *   OtherKeyError when the keys in memory are not the ones of the signed-in user
 */
export async function grantAccess(
  orgId: string,
  member: MemberKeys & { userId: string }
): Promise<void> {
  // Not the key in memory: the workspace may have a new one since this tab read it
  const result = await useEncryption().readWorkspaceKey(orgId, { fresh: true });
  if (result.kind === 'locked') throw new KeysClearedError();
  if (result.kind !== 'key') throw new Error(`No workspace key to share: ${result.kind}`);
  await withKeys(async (keys) => {
    const { publicKey } = await ownPublicKeys();
    // Version 1 names its maker, and the member opens it with that public key
    if (!member.pqPublicKey) await assertOwnKeys({ publicKey, pqPublicKey: null }, keys);
    keys.check();
    // The workspace may get another key between the read above and the request
    await sealAndSend(
      orgId,
      async ({ key, keyEpoch }) => {
        const share = await sealKeyShare(
          key,
          member,
          { organizationId: orgId, userId: member.userId },
          { publicKey, privateKey: keys.privateKey }
        );
        // After a lock the workspace key is zeroed: such a share must not leave
        keys.check();
        return { ...share, keyEpoch };
      },
      (share) =>
        encryptionService.shareWorkspaceKey(orgId, { targetUserId: member.userId, ...share })
    );
  });
}

async function tryEnable(orgId: string, workspaceKey: Uint8Array, keys: BorrowedKeys) {
  const pqPublicKey = await loadHybridKey(keys);
  const { publicKey } = await ownPublicKeys();
  // sealOwnKeyShare() proves the hybrid key only
  await assertOwnKeys({ publicKey, pqPublicKey: null }, keys);
  const share = await sealOwnKeyShare(
    workspaceKey,
    { publicKey, pqPublicKey },
    keys,
    { organizationId: orgId, userId: keys.userId },
    { publicKey, privateKey: keys.privateKey }
  );
  keys.check();
  await encryptionService.enableWorkspaceEncryption(orgId, share);
  return pqPublicKey ? 'hybrid' : 'classical';
}

/**
 * Encrypt a workspace with a new key, and give the user the first share of it.
 * @returns the format of that share: classical when the user has no hybrid key yet
 */
export async function enableWithNewKey(orgId: string): Promise<'hybrid' | 'classical'> {
  const { generateKey } = await import('@librediary/shared/crypto');
  const workspaceKey = await generateKey();
  try {
    return await withKeys(async (keys) => {
      try {
        return await tryEnable(orgId, workspaceKey, keys);
      } catch (error) {
        // Another tab added the hybrid key since the read
        if (!isKeyChange(error)) throw error;
        return tryEnable(orgId, workspaceKey, keys);
      }
    });
  } finally {
    workspaceKey.fill(0);
    // A key from before the purge may still be in memory. Also after an error: the answer
    // may be lost although the server did it
    dropWorkspaceKey(orgId);
  }
}

export async function memberFingerprint(member: MemberKeys): Promise<string> {
  const { keyFingerprint } = await import('@librediary/shared/crypto');
  return keyFingerprint(
    fromBase64(member.publicKey),
    member.pqPublicKey ? fromBase64(member.pqPublicKey) : null
  );
}

/**
 * The fingerprint of the user's own keys. The public keys come from the server, so they are
 * first checked against the private keys in memory: else the server could show the same
 * false key to the member and to the admin who compares.
 * @throws OtherKeyError when they do not match, KeysClearedError when the tab is locked
 */
export async function ownFingerprint(): Promise<string> {
  return withKeys(async (keys) => {
    const publicKeys = await ownPublicKeys();
    keys.check();
    if (publicKeys.pqPublicKey && !keys.pqPrivateKey) await loadHybridKey(keys);
    if (!publicKeys.pqPublicKey && keys.pqPrivateKey) throw new OtherKeyError();
    await assertOwnKeys(publicKeys, keys);
    keys.check();
    return memberFingerprint(publicKeys);
  });
}
