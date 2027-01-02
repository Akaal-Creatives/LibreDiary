/**
 * An unlocked encrypted workspace with real keys, and a file server that only keeps the
 * bytes it gets. Nothing of the encryption is mocked: only the requests are.
 */
import { vi } from 'vitest';
import type { FileInfo, Organization } from '@librediary/shared';
import {
  encrypt,
  encryptForRecipient,
  generateKey,
  generateKeyPair,
  serialise,
} from '@librediary/shared/crypto';
import { useEncryption } from '@/composables/useEncryption';
import { ApiError } from '@/services/api';
import { encryptionService, type WorkspaceKeyShare } from '@/services/encryption.service';
import { FileDownloadError, filesService, type StoredFile } from '@/services/files.service';
import { useAuthStore } from '@/stores/auth';

export const ORG = 'org-1';
export const USER = 'user-1';

/** A whole image of one pixel, as the bytes of a file. */
export const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  ),
  (c) => c.charCodeAt(0)
);
export const PDF = new TextEncoder().encode('%PDF-1.7\nsecret text of the file\n%%EOF');

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

export function fileOf(bytes: Uint8Array, name = 'photo.png', type = 'image/png'): File {
  return new File([bytes as BlobPart], name, { type });
}

/** What the server says of a workspace after encryption was turned off and it has files. */
export const TURNED_OFF = { isEncrypted: false, hasFileKeys: true };

/** Sign a member in, with one workspace for each entry (id: encrypted, or its fields). */
export function signIn(
  workspaces: Record<string, boolean | Partial<Organization>> = { [ORG]: true }
): void {
  const auth = useAuthStore();
  auth.setUser({ id: USER, email: 'user@example.com', name: 'User' } as never);
  auth.setOrganizations(
    Object.entries(workspaces).map(
      ([id, state]) =>
        ({
          id,
          name: id,
          slug: id,
          ...(typeof state === 'boolean' ? { isEncrypted: state, hasFileKeys: state } : state),
        }) as Organization
    ),
    Object.keys(workspaces).map((organizationId) => ({ organizationId, role: 'OWNER' }))
  );
  auth.setCurrentOrganization(Object.keys(workspaces)[0]!);
}

/** The key shares of the member on the server, by key number, and the number of the present key. */
interface KeyServer {
  present: number;
  /** False: the workspace has the key, and this member has no share of it yet. */
  hasShare: boolean;
  shares: Map<number, WorkspaceKeyShare>;
  publicKey: Uint8Array;
}
let keyServer: KeyServer | null = null;

async function addShare(server: KeyServer, keyEpoch: number, workspaceKey: Uint8Array) {
  const sender = await generateKeyPair();
  const share = await encryptForRecipient(workspaceKey, sender.privateKey, server.publicKey);
  server.shares.set(keyEpoch, {
    version: 1,
    keyEpoch,
    encryptedKey: base64(share.encryptedKey),
    nonce: base64(share.nonce),
    sharedByPublicKey: base64(sender.publicKey),
  } as WorkspaceKeyShare);
}

/** Unlock this tab with a workspace key, which the server hands out as a real key share. */
export async function unlockWith(key?: Uint8Array): Promise<Uint8Array> {
  const workspaceKey = key ?? (await generateKey());
  const own = await generateKeyPair();
  const server: KeyServer = {
    present: 1,
    hasShare: true,
    shares: new Map(),
    publicKey: own.publicKey,
  };
  keyServer = server;
  await addShare(server, 1, workspaceKey);
  vi.spyOn(encryptionService, 'getWorkspaceKeyShare').mockImplementation(
    async (_orgId, olderEpoch) => {
      const isPresent = olderEpoch === undefined || olderEpoch === server.present;
      const share =
        isPresent && !server.hasShare ? undefined : server.shares.get(olderEpoch ?? server.present);
      if (!share) throw new ApiError('KEY_SHARE_NOT_FOUND', 'No key share');
      return share;
    }
  );
  const encryption = useEncryption();
  encryption.clearKeys();
  encryption.privateKey.value = own.privateKey;
  encryption.isUnlocked.value = true;
  return workspaceKey;
}

/**
 * The workspace gets a new key on the server. This tab does not hear of it. The older shares
 * stay, as in the table RetiredKeyShare. `hasShare` false: nobody gave this member the new key.
 */
export async function rotateKey({ hasShare = true } = {}): Promise<Uint8Array> {
  if (!keyServer) throw new Error('Unlock the workspace first');
  const next = await generateKey();
  keyServer.present += 1;
  keyServer.hasShare = hasShare;
  await addShare(keyServer, keyServer.present, next);
  return next;
}

/** An admin gives this member a share of the present key. */
export function grantKey(): void {
  if (!keyServer) throw new Error('Unlock the workspace first');
  keyServer.hasShare = true;
}

/** The public key of the member, in the form of the server. */
export function ownPublicKey(): string {
  if (!keyServer) throw new Error('Unlock the workspace first');
  return base64(keyServer.publicKey);
}

/** What the server answers to content that was sealed with the number of another key. */
export function checkKeyEpoch(named: number | undefined): void {
  if (!keyServer) throw new Error('Unlock the workspace first');
  if ((named ?? 1) !== keyServer.present) {
    throw new ApiError('KEY_EPOCH_OUTDATED', 'Nothing was saved', {
      keyEpoch: keyServer.present,
    });
  }
}

export function lockWorkspace(): void {
  useEncryption().clearKeys();
}

/** The form that database cell files had before files got keys of their own. */
export async function oldEnvelope(bytes: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
  return serialise(await encrypt(bytes, key));
}

interface StoredUpload {
  bytes: Uint8Array;
  info: FileInfo;
  key: string | undefined;
}

/** A server that keeps what it is sent and gives it back, by file id and by upload path. */
export function fakeFileServer(maxFileSize = 10_485_760) {
  const stored: StoredUpload[] = [];

  function put(
    bytes: Uint8Array,
    name: string,
    type: string,
    encrypted: boolean,
    orgId = ORG,
    keyEpoch = 1
  ) {
    const n = stored.length + 1;
    const extension = name.slice(name.lastIndexOf('.'));
    const info: FileInfo = {
      id: `file-${n}`,
      organizationId: orgId,
      pageId: null,
      name: `stored-${n}${extension}`,
      originalName: name,
      mimeType: type,
      size: bytes.length,
      storageType: 'LOCAL',
      storagePath: `${orgId}/stored-${n}${extension}`,
      url: `/uploads/${orgId}/stored-${n}${extension}`,
      encrypted,
      keyEpoch,
      uploadedById: USER,
      createdAt: '2026-12-31T10:00:00.000Z',
    };
    stored.push({ bytes, info, key: undefined });
    return stored[stored.length - 1]!;
  }

  function fileOfEntry(entry: StoredUpload | undefined): StoredFile {
    if (!entry) throw new FileDownloadError(404);
    return {
      blob: new Blob([entry.bytes as BlobPart], { type: entry.info.mimeType }),
      keyEpoch: entry.info.keyEpoch ?? 1,
    };
  }

  const uploadFile = vi
    .spyOn(filesService, 'uploadFile')
    .mockImplementation(async (orgId, file, options, _onProgress, key) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // As uploadFileOnce() of the server: the first answer comes before the check of the key
      const known = key === undefined ? undefined : stored.find((entry) => entry.key === key);
      if (known) return { file: known.info };
      const encrypted = options?.encrypted ?? false;
      if (encrypted) checkKeyEpoch(options?.keyEpoch);
      const entry = put(bytes, file.name, file.type, encrypted, orgId, options?.keyEpoch);
      entry.key = key;
      return { file: entry.info };
    });
  const getLimits = vi
    .spyOn(filesService, 'getLimits')
    .mockResolvedValue({ limits: { maxFileSize } });
  const downloadUpload = vi
    .spyOn(filesService, 'downloadUpload')
    .mockImplementation(async (path) => fileOfEntry(stored.find(({ info }) => info.url === path)));
  const downloadFile = vi
    .spyOn(filesService, 'downloadFile')
    .mockImplementation(async (_orgId, id) =>
      fileOfEntry(stored.find(({ info }) => info.id === id))
    );

  return { stored, put, uploadFile, getLimits, downloadUpload, downloadFile };
}
