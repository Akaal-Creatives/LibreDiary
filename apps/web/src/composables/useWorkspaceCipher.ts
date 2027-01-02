import type { Organization } from '@librediary/shared';
import { useAuthStore } from '@/stores/auth';
import { UnreadableEntryError, type EntryCipher } from '@/services/entry-cipher';
import type { DocCipher } from '@/services/local-ydoc';
import { isApiError } from '@/services/api';
import type { WorkspaceKey } from '@/services/workspace-key';
import { assertNotZeroed, useEncryption, type WorkspaceKeyResult } from './useEncryption';

/** The server stored nothing: the content has the number of another key than the present one. */
const KEY_EPOCH_OUTDATED = 'KEY_EPOCH_OUTDATED';

/** Content would leave the device unencrypted: the encrypted workspace is locked. */
export class WorkspaceLockedError extends Error {
  constructor(message = 'The encrypted workspace is locked', options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceLockedError';
  }
}

/**
 * Content was sealed with a key that the workspace has replaced, and this member has no share of
 * the new one yet. Nothing was stored. The text stays where it is after any failed save.
 */
export class WaitingForKeyError extends WorkspaceLockedError {
  constructor(options?: ErrorOptions) {
    super('The workspace has a new key that this member cannot open yet', options);
    this.name = 'WaitingForKeyError';
  }
}

export type WorkspaceKeyState =
  { kind: 'plain' } | { kind: 'locked' } | ({ kind: 'key' } & WorkspaceKey);

/** The present key of a workspace, when this tab can open it now, or null. */
export async function workspaceKey(orgId: string): Promise<WorkspaceKey | null> {
  const encryption = useEncryption();
  if (!encryption.isUnlocked.value) return null;
  const key = await encryption.getWorkspaceKey(orgId);
  // Locked during the wait: the array holds zeroes now
  return encryption.isUnlocked.value ? key : null;
}

/** The key with this number, to open what it sealed, or null. Never another key. */
export async function workspaceKeyOf(
  orgId: string,
  keyEpoch: number
): Promise<WorkspaceKey | null> {
  const encryption = useEncryption();
  if (!encryption.isUnlocked.value) return null;
  const result = await encryption.readWorkspaceKeyOf(orgId, keyEpoch);
  return encryption.isUnlocked.value && result.kind === 'key' ? result : null;
}

async function keyStateOf(org: Organization | undefined): Promise<WorkspaceKeyState> {
  if (!useAuthStore().user || !org) return { kind: 'locked' };
  if (org.isEncrypted === false) return { kind: 'plain' };
  const key = await workspaceKey(org.id);
  return key ? { kind: 'key', ...key } : { kind: 'locked' };
}

const organizationById = (orgId: string | null) =>
  useAuthStore().organizations.find(({ id }) => id === orgId);

/**
 * Whether a workspace is encrypted and, if so, whether this tab holds its key.
 * Only a loaded workspace of a signed-in user can be 'plain': after an expired
 * session nothing says so, and the answer is 'locked'.
 */
export async function workspaceKeyState(orgId: string): Promise<WorkspaceKeyState> {
  return keyStateOf(organizationById(orgId));
}

/** workspaceKeyState() of the workspace that is open now. */
export async function currentWorkspaceKey(): Promise<WorkspaceKeyState> {
  return keyStateOf(useAuthStore().currentOrganization);
}

/** True only for a workspace that is loaded and not encrypted. */
export function isPlainWorkspace(orgId: string | null): boolean {
  return !!useAuthStore().user && organizationById(orgId)?.isEncrypted === false;
}

/**
 * False only when no file of the workspace can be ciphertext. Files stay encrypted after
 * encryption is turned off, and the server keeps the keys for them: `hasFileKeys` says so.
 */
export function mayHoldSealedFiles(orgId: string | null): boolean {
  return !isPlainWorkspace(orgId) || organizationById(orgId)?.hasFileKeys === true;
}

/** @throws WorkspaceLockedError */
async function presentKey(orgId: string): Promise<WorkspaceKey> {
  const key = await workspaceKey(orgId);
  if (!key) throw new WorkspaceLockedError();
  return key;
}

/** @throws WorkspaceLockedError */
async function keyWithNumber(orgId: string, keyEpoch: number): Promise<Uint8Array> {
  const found = await workspaceKeyOf(orgId, keyEpoch);
  if (!found) throw new WorkspaceLockedError();
  return found.key;
}

/**
 * The key after the server refused the one with number `refused`. Another request may have read
 * the new share already: then it is not read again.
 * @throws WaitingForKeyError when the share is still the refused one, or there is none;
 *   WorkspaceLockedError after a lock; the error of the request when the server did not answer
 */
async function keyAfter(orgId: string, refused: WorkspaceKey, cause: unknown) {
  const { isUnlocked, readWorkspaceKey } = useEncryption();
  const isRefused = (read: WorkspaceKeyResult) =>
    read.kind === 'key' && read.keyEpoch === refused.keyEpoch;
  let next = await readWorkspaceKey(orgId);
  if (isRefused(next)) next = await readWorkspaceKey(orgId, { fresh: true });
  if (!isUnlocked.value) throw new WorkspaceLockedError();
  if (isRefused(next)) throw new WaitingForKeyError({ cause });
  switch (next.kind) {
    case 'key':
      return next;
    case 'noShare':
    case 'notOpened':
      throw new WaitingForKeyError({ cause });
    case 'locked':
      throw new WorkspaceLockedError();
    case 'unread':
      throw cause;
    default: {
      const unknown: never = next;
      throw new Error(`Unknown key result ${JSON.stringify(unknown)}`);
    }
  }
}

/**
 * The only way to send content that the workspace key seals: take the present key, `seal`, then
 * `send` the result with its number. When the workspace got another key meanwhile, the server
 * stores nothing. The share is then read again, and the plain content is sealed and sent one
 * more time. Not more often: a key that changes twice in that time is no case to fight for.
 *
 * `seal` must make all that depends on the key, and must not keep the key.
 * @throws WaitingForKeyError, WorkspaceLockedError, KeysClearedError, or the error of `send`
 */
export async function sealAndSend<S extends { keyEpoch: number }, T>(
  orgId: string,
  seal: (key: WorkspaceKey) => Promise<S>,
  send: (sealed: S) => Promise<T>
): Promise<T> {
  const attempt = async (key: WorkspaceKey) => {
    const sealed = await seal(key);
    if (sealed.keyEpoch !== key.keyEpoch) throw new Error('Sealed content has a wrong key number');
    // A lock zeroes the key at any moment: what zeroes sealed must not leave
    assertNotZeroed(key.key);
    return send(sealed);
  };

  const first = await presentKey(orgId);
  try {
    return await attempt(first);
  } catch (error) {
    if (!isApiError(error, KEY_EPOCH_OUTDATED)) throw error;
    const next = await keyAfter(orgId, first, error);
    return attempt(next).catch((again: unknown) => {
      throw isApiError(again, KEY_EPOCH_OUTDATED)
        ? new WaitingForKeyError({ cause: again })
        : again;
    });
  }
}

/**
 * The cipher for an encrypted workspace's local copies, or null while it is locked. A page can
 * stay open for days, so each use takes the key that the workspace has then. What is kept on the
 * device has the number of its key, and is opened with that one.
 */
export async function workspaceCipher(orgId: string): Promise<DocCipher | null> {
  if (!(await workspaceKey(orgId))) return null;
  const encryption = useEncryption();
  return {
    encrypt: async (data) => encryption.encryptBinary(data, await presentKey(orgId)),
    decrypt: async ({ sealed, keyEpoch }) =>
      encryption.decryptBinary(sealed, await keyWithNumber(orgId, keyEpoch)),
  };
}

/**
 * The cipher for the entries of an encrypted page that syncs (content format 2), or null while
 * the workspace is locked. It belongs to one key for good: the one with number `keyEpoch`, or
 * the present one. An entry does not name its key, so one document must never hold entries of
 * two. Each use reads that key again, because a lock takes it away.
 */
export async function workspaceEntryCipher(
  orgId: string,
  keyEpoch?: number
): Promise<EntryCipher | null> {
  const bound =
    keyEpoch === undefined ? await workspaceKey(orgId) : await workspaceKeyOf(orgId, keyEpoch);
  if (!bound) return null;
  const number = bound.keyEpoch;
  // Loaded before the key is read, so that no wait lies between the key and its use
  const e2ee = await import('@librediary/shared/crypto');
  return {
    keyEpoch: number,
    async seal(kind, bytes) {
      const key = await keyWithNumber(orgId, number);
      // sealSyncEntry copies the key before its first wait, so it never seals with zeroes
      assertNotZeroed(key);
      const entry = await e2ee.sealSyncEntry(key, orgId, kind, bytes);
      assertNotZeroed(key);
      return entry;
    },
    async open(entry) {
      const key = await keyWithNumber(orgId, number);
      try {
        const opened = await e2ee.openSyncEntry(key, orgId, entry);
        // Locked during the wait: the text must not reach a page any more
        assertNotZeroed(key);
        return opened;
      } catch (error) {
        throw error instanceof e2ee.SyncEntryError ? new UnreadableEntryError(error) : error;
      }
    },
  };
}
