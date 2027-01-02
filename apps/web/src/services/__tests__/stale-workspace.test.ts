/**
 * Another admin turned encryption on, and this tab does not know yet: the server answers
 * 422 FILE_NOT_ENCRYPTED. Real stores, real encryption, a real local queue.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import { isSealedFile } from '@librediary/shared/utils';
import { openFile } from '@librediary/shared/crypto';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { useAuthStore } from '@/stores/auth';
import { useUploadsStore } from '@/stores/uploads';
import {
  fakeFileServer,
  fileOf,
  lockWorkspace,
  ORG,
  PNG,
  signIn,
  unlockWith,
  USER,
} from '@/test/encrypted-workspace';
import { ApiError } from '../api';
import { organizationsService } from '../organizations.service';
import { closeLocalDb } from '../local-db';
import { listUploads } from '../upload-offline';
import { clearFileCache, resetUploadLimit, uploadWorkspaceFile } from '../secure-files';

const toast = vi.hoisted(() => ({ info: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

const TOLD = 'This workspace is encrypted now. LibreDiary encrypts each new file.';

describe('a tab that does not know that its workspace is encrypted', () => {
  let server: ReturnType<typeof fakeFileServer>;
  let getOrganization: ReturnType<typeof vi.spyOn>;
  /** What each request held: true for ciphertext. */
  let sent: boolean[];

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    setActivePinia(createPinia());
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    Object.values(toast).forEach((mock) => mock.mockReset());
    server = fakeFileServer();
    sent = [];
    const store = server.uploadFile.getMockImplementation()!;
    server.uploadFile.mockImplementation(async (...args) => {
      const sealed = isSealedFile(new Uint8Array(await args[1].arrayBuffer()));
      sent.push(sealed);
      if (!sealed) throw new ApiError('FILE_NOT_ENCRYPTED', 'The file is not encrypted');
      return store(...args);
    });
    getOrganization = vi.spyOn(organizationsService, 'getOrganization').mockResolvedValue({
      organization: { id: ORG, name: 'New name', isEncrypted: true, hasFileKeys: true },
    } as never);
    resetUploadLimit();
    clearFileCache();
    signIn({ [ORG]: false });
  });

  afterEach(async () => {
    useUploadsStore().reset();
    lockWorkspace();
    await closeLocalDb();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const organization = () => useAuthStore().organizations[0]!;

  it('reloads the workspace, tells the member and sends ciphertext', async () => {
    const key = await unlockWith();
    await uploadWorkspaceFile(ORG, fileOf(PNG), { pageId: 'p' });
    expect(sent).toEqual([false, true]);
    expect(await openFile(server.stored[0]!.bytes, key, ORG)).toEqual(PNG);
    expect(server.uploadFile.mock.calls[1]![2]).toEqual({
      pageId: 'p',
      encrypted: true,
      keyEpoch: 1,
    });
    expect(getOrganization).toHaveBeenCalledWith(ORG);
    expect(organization()).toMatchObject({ name: 'New name', isEncrypted: true });
    expect(toast.info.mock.calls).toEqual([[TOLD]]);
  });

  it.each([
    ['the reload works', () => undefined],
    [
      'the reload fails',
      () => getOrganization.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline')),
    ],
    [
      'the reload gives an old cached answer',
      () => getOrganization.mockResolvedValue({ organization: { id: ORG, isEncrypted: false } }),
    ],
  ])('asks to unlock and never sends readable bytes again when %s', async (_name, prepare) => {
    prepare();
    await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).rejects.toThrow(WorkspaceLockedError);
    await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).rejects.toThrow(WorkspaceLockedError);
    expect(sent).toEqual([false]);
    expect(organization().isEncrypted).toBe(true);
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it('does not take a refused logo for this case', async () => {
    await expect(uploadWorkspaceFile(ORG, fileOf(PNG), { purpose: 'logo' })).rejects.toMatchObject({
      code: 'FILE_NOT_ENCRYPTED',
    });
    expect(sent).toEqual([false]);
    expect(getOrganization).not.toHaveBeenCalled();
  });

  describe('the offline queue', () => {
    async function queueTwo() {
      const uploads = useUploadsStore();
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      await uploads.queueImage(fileOf(PNG, 'a.png'), ORG, null);
      await uploads.queueImage(fileOf(PNG, 'b.png'), ORG, null);
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      return uploads;
    }

    it('seals each image and stores the ciphertext before it sends it', async () => {
      const key = await unlockWith();
      const uploads = await queueTwo();
      const [first] = await listUploads(USER);
      await uploads.sync();
      expect(sent).toEqual([false, true, true]);
      expect(server.stored[0]!.key).toBe(`${first!.id}-sealed`);
      const [entry] = await listUploads(USER);
      expect(entry!.data).toEqual(server.stored[0]!.bytes);
      expect(await openFile(entry!.data, key, ORG)).toEqual(PNG);
      expect(toast.info.mock.calls).toEqual([[TOLD]]);
    });

    it('keeps the images while locked, and no retry sends a readable one', async () => {
      const uploads = await queueTwo();
      expect((await uploads.sync())!.stopped).toBe(true);
      expect((await uploads.sync())!.stopped).toBe(true);
      expect(sent).toEqual([false]);
      expect(await listUploads(USER)).toHaveLength(2);

      await unlockWith();
      await uploads.sync();
      expect(sent).toEqual([false, true, true]);
    });
  });
});
