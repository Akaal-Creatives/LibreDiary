/**
 * Files Store — E2EE integration tests
 *
 * The store sends a file encrypted and gives it back decrypted, with real keys.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { isSealedFile } from '@librediary/shared/utils';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { ApiError } from '@/services/api';
import { clearFileCache, resetUploadLimit } from '@/services/secure-files';
import {
  fakeFileServer,
  fileOf,
  lockWorkspace,
  ORG,
  PDF,
  signIn,
  unlockWith,
} from '@/test/encrypted-workspace';
import { useFilesStore } from '../files';

const pdf = () => fileOf(PDF, 'a.pdf', 'application/pdf');

describe('Files Store — E2EE integration', () => {
  let server: ReturnType<typeof fakeFileServer>;

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    server = fakeFileServer();
    resetUploadLimit();
    clearFileCache();
  });

  afterEach(() => {
    lockWorkspace();
    vi.restoreAllMocks();
  });

  it('sends ciphertext and gives the original back', async () => {
    signIn();
    await unlockWith();
    const store = useFilesStore();

    const info = await store.uploadFile(pdf(), { pageId: 'page-1' });
    expect(store.files).toEqual([info]);
    expect(isSealedFile(server.stored[0]!.bytes)).toBe(true);

    const blob = await store.downloadFile(info.id);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PDF);
  });

  it('sends the file as it is in a plain workspace', async () => {
    signIn({ [ORG]: false });
    const store = useFilesStore();
    const info = await store.uploadFile(pdf());
    expect(server.stored[0]!.bytes).toEqual(PDF);
    expect(new Uint8Array(await (await store.downloadFile(info.id)).arrayBuffer())).toEqual(PDF);
  });

  it.each([
    ['is locked', async () => undefined],
    [
      'has no key for this member',
      async () => {
        await unlockWith();
        const { encryptionService } = await import('@/services/encryption.service');
        vi.mocked(encryptionService.getWorkspaceKeyShare).mockRejectedValue(
          new ApiError('KEY_SHARE_NOT_FOUND', 'none')
        );
      },
    ],
  ])('refuses to upload while the workspace %s', async (_name, prepare) => {
    signIn();
    await prepare();
    const store = useFilesStore();
    await expect(store.uploadFile(pdf())).rejects.toThrow(WorkspaceLockedError);
    expect(server.uploadFile).not.toHaveBeenCalled();
    expect(store.uploading).toBe(false);
  });
});
