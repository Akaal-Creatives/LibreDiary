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
import { encryptionService } from '@/services/encryption.service';
import { FileDownloadError, filesService } from '@/services/files.service';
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

/** Unlock this tab with a workspace key, which the server hands out as a real key share. */
export async function unlockWith(key?: Uint8Array): Promise<Uint8Array> {
  const workspaceKey = key ?? (await generateKey());
  const own = await generateKeyPair();
  const sender = await generateKeyPair();
  const share = await encryptForRecipient(workspaceKey, sender.privateKey, own.publicKey);
  vi.spyOn(encryptionService, 'getWorkspaceKeyShare').mockResolvedValue({
    version: 1,
    encryptedKey: base64(share.encryptedKey),
    nonce: base64(share.nonce),
    sharedByPublicKey: base64(sender.publicKey),
  } as never);
  const encryption = useEncryption();
  encryption.clearKeys();
  encryption.privateKey.value = own.privateKey;
  encryption.isUnlocked.value = true;
  return workspaceKey;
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

  function put(bytes: Uint8Array, name: string, type: string, encrypted: boolean, orgId = ORG) {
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
      uploadedById: USER,
      createdAt: '2026-12-31T10:00:00.000Z',
    };
    stored.push({ bytes, info, key: undefined });
    return stored[stored.length - 1]!;
  }

  function blobOf(entry: StoredUpload | undefined): Blob {
    if (!entry) throw new FileDownloadError(404);
    return new Blob([entry.bytes as BlobPart], { type: entry.info.mimeType });
  }

  const uploadFile = vi
    .spyOn(filesService, 'uploadFile')
    .mockImplementation(async (orgId, file, options, _onProgress, key) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const entry = put(bytes, file.name, file.type, options?.encrypted ?? false, orgId);
      entry.key = key;
      return { file: entry.info };
    });
  const getLimits = vi
    .spyOn(filesService, 'getLimits')
    .mockResolvedValue({ limits: { maxFileSize } });
  const downloadUpload = vi
    .spyOn(filesService, 'downloadUpload')
    .mockImplementation(async (path) => blobOf(stored.find(({ info }) => info.url === path)));
  const downloadFile = vi
    .spyOn(filesService, 'downloadFile')
    .mockImplementation(async (_orgId, id) => blobOf(stored.find(({ info }) => info.id === id)));

  return { stored, put, uploadFile, getLimits, downloadUpload, downloadFile };
}
