import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { isSealedFile } from '@librediary/shared/utils';
import { generateKey, sealFile } from '@librediary/shared/crypto';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import {
  fakeFileServer,
  fileOf,
  lockWorkspace,
  oldEnvelope,
  ORG,
  PDF,
  PNG,
  signIn,
  unlockWith,
} from '@/test/encrypted-workspace';
import { ApiError } from '../api';
import {
  clearFileCache,
  FileUnreadableError,
  openWorkspaceFile,
  resetUploadLimit,
  uploadWorkspaceFile,
} from '../secure-files';

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe('secure files', () => {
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

  describe('uploadWorkspaceFile', () => {
    it.each([
      ['an image', fileOf(PNG), PNG],
      ['a PDF', fileOf(PDF, 'a.pdf', 'application/pdf'), PDF],
      ['a text file', fileOf(new TextEncoder().encode('secret'), 'a.txt', 'text/plain'), null],
    ])('sends %s as ciphertext that opens to the original', async (_name, file, plain) => {
      signIn();
      await unlockWith();
      const { file: info } = await uploadWorkspaceFile(ORG, file, { pageId: 'page-1' });

      const [upload] = server.stored;
      const original = plain ?? (await bytesOf(file));
      expect(isSealedFile(upload!.bytes)).toBe(true);
      expect(upload!.bytes.slice(0, 4)).not.toEqual(original.slice(0, 4));
      expect(server.uploadFile.mock.calls[0]![2]).toEqual({ pageId: 'page-1', encrypted: true });
      expect(upload!.info).toMatchObject({ originalName: file.name, mimeType: file.type });
      expect(await bytesOf(await openWorkspaceFile(ORG, { fileId: info.id }))).toEqual(original);
    });

    it('sends the very same file in a plain workspace, with no other request', async () => {
      signIn({ [ORG]: false });
      const file = fileOf(PNG);
      const progress = vi.fn();
      await uploadWorkspaceFile(ORG, file, { pageId: 'p' }, progress);
      expect(server.uploadFile.mock.calls).toEqual([
        [ORG, file, { pageId: 'p' }, progress, undefined],
      ]);
      expect(server.uploadFile.mock.calls[0]![1]).toBe(file);
      expect(server.getLimits).not.toHaveBeenCalled();
    });

    it('refuses a locked workspace before any request', async () => {
      signIn();
      await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).rejects.toThrow(WorkspaceLockedError);
      expect(server.uploadFile).not.toHaveBeenCalled();
      expect(server.getLimits).not.toHaveBeenCalled();
    });

    it('goes by the workspace of the upload, not by the open one', async () => {
      signIn({ plain: false, [ORG]: true });
      await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).rejects.toThrow(WorkspaceLockedError);
      await expect(uploadWorkspaceFile('unknown', fileOf(PNG))).rejects.toThrow(
        WorkspaceLockedError
      );
      expect(server.uploadFile).not.toHaveBeenCalled();
    });

    it('never sends a file under a key that a lock cleared during the upload', async () => {
      signIn();
      await unlockWith();
      const file = fileOf(PNG);
      const read = file.arrayBuffer.bind(file);
      vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
        lockWorkspace();
        return read();
      });
      await expect(uploadWorkspaceFile(ORG, file)).rejects.toThrow();
      expect(server.uploadFile).not.toHaveBeenCalled();
    });

    it('sends the logo as it is, marked as the logo', async () => {
      signIn();
      const file = fileOf(PNG);
      await uploadWorkspaceFile(ORG, file, { purpose: 'logo' });
      expect(server.uploadFile).toHaveBeenCalledWith(
        ORG,
        file,
        { purpose: 'logo' },
        undefined,
        undefined
      );
    });

    it('refuses a file over the limit before it encrypts, and permits the limit itself', async () => {
      server.getLimits.mockResolvedValue({ limits: { maxFileSize: PNG.length } });
      signIn();
      await unlockWith();
      await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).resolves.toBeDefined();
      const over = fileOf(new Uint8Array(PNG.length + 1), 'a.bin', 'application/octet-stream');
      await expect(uploadWorkspaceFile(ORG, over)).rejects.toMatchObject({
        code: 'FILE_TOO_LARGE',
      });
      expect(server.uploadFile).toHaveBeenCalledTimes(1);
      expect(server.getLimits).toHaveBeenCalledTimes(1);
    });

    it('goes on when the server cannot tell its limit, but not when there is no network', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      signIn();
      await unlockWith();
      server.getLimits.mockRejectedValueOnce(new ApiError('FILE_NOT_FOUND', 'old server'));
      await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).resolves.toBeDefined();
      server.getLimits.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'down'));
      await expect(uploadWorkspaceFile(ORG, fileOf(PNG))).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
      });
    });

    it('goes by the bytes, not by the name or the claimed type', async () => {
      signIn();
      await unlockWith();
      const program = fileOf(
        Uint8Array.from([0x4d, 0x5a, ...new Array<number>(80).fill(0)]),
        'photo.png'
      );
      await expect(uploadWorkspaceFile(ORG, program)).rejects.toMatchObject({
        code: 'FILE_TYPE_NOT_ALLOWED',
      });
      await expect(uploadWorkspaceFile(ORG, fileOf(PNG, 'a.svg'))).rejects.toMatchObject({
        code: 'FILE_TYPE_NOT_ALLOWED',
      });
      expect(server.uploadFile).not.toHaveBeenCalled();

      await uploadWorkspaceFile(ORG, fileOf(PDF, 'a.png', 'image/png'));
      expect(server.stored[0]!.info.mimeType).toBe('application/pdf');
    });
  });

  describe('openWorkspaceFile', () => {
    it('opens a sealed file by its upload path, with the type read from the bytes', async () => {
      signIn();
      const key = await unlockWith();
      const { info } = server.put(await sealFile(PNG, key, ORG), 'a.png', 'text/html', true);
      const blob = await openWorkspaceFile(ORG, { path: info.url! });
      expect(blob.type).toBe('image/png');
      expect(await bytesOf(blob)).toEqual(PNG);
    });

    it('opens a cell file from before files had keys of their own', async () => {
      signIn();
      const key = await unlockWith();
      const { info } = server.put(await oldEnvelope(PDF, key), 'a.pdf', 'application/pdf', false);
      expect(await bytesOf(await openWorkspaceFile(ORG, { fileId: info.id }))).toEqual(PDF);
    });

    it('gives an old readable file as it is, also while the workspace is locked', async () => {
      signIn();
      const { info } = server.put(PNG, 'a.png', 'image/png', false);
      expect(await bytesOf(await openWorkspaceFile(ORG, { path: info.url! }))).toEqual(PNG);
    });

    it('refuses a sealed file of a locked workspace', async () => {
      signIn();
      const key = await generateKey();
      const sealed = server.put(await sealFile(PNG, key, ORG), 'a.png', 'image/png', true);
      const old = server.put(await oldEnvelope(PNG, key), 'a.png', 'image/png', false);
      for (const { info } of [sealed, old]) {
        await expect(openWorkspaceFile(ORG, { fileId: info.id })).rejects.toThrow(
          WorkspaceLockedError
        );
      }
    });

    it('refuses a file under another key, and never gives its bytes', async () => {
      signIn();
      await unlockWith();
      const other = await generateKey();
      const sealed = server.put(await sealFile(PNG, other, ORG), 'a.png', 'image/png', true);
      const old = server.put(await oldEnvelope(PNG, other), 'a.png', 'image/png', false);
      for (const { info } of [sealed, old]) {
        await expect(openWorkspaceFile(ORG, { fileId: info.id })).rejects.toThrow(
          FileUnreadableError
        );
      }
    });

    it('gives no web page type to a file, so that the browser runs nothing in it', async () => {
      signIn();
      const key = await unlockWith();
      const page = new TextEncoder().encode('<html><script>alert(1)</script></html>');
      const { info } = server.put(await sealFile(page, key, ORG), 'a.txt', 'text/html', true);
      const blob = await openWorkspaceFile(ORG, { fileId: info.id });
      expect(blob.type).toBe('application/octet-stream');
    });

    it('returns the download itself in a plain workspace', async () => {
      signIn({ [ORG]: false });
      const { info } = server.put(PDF, 'a.pdf', 'application/pdf', false);
      const blob = await openWorkspaceFile(ORG, { fileId: info.id });
      expect(blob).toBe(await server.downloadFile.mock.results[0]!.value);
    });
  });

  describe('the cache in memory', () => {
    it('reads a file one time, and again after a lock', async () => {
      signIn();
      const key = await unlockWith();
      const { info } = server.put(await sealFile(PNG, key, ORG), 'a.png', 'image/png', true);
      await openWorkspaceFile(ORG, { path: info.url! });
      await openWorkspaceFile(ORG, { path: info.url! });
      expect(server.downloadUpload).toHaveBeenCalledTimes(1);

      lockWorkspace();
      await expect(openWorkspaceFile(ORG, { path: info.url! })).rejects.toThrow(
        WorkspaceLockedError
      );
    });

    it('drops the file that was used longest ago when it is over its limit', async () => {
      signIn();
      const key = await unlockWith();
      const big = new Uint8Array(30 * 1024 * 1024);
      const paths: string[] = [];
      for (let n = 0; n < 3; n++) {
        const sealed = await sealFile(big, key, ORG);
        paths.push(server.put(sealed, `${n}.bin`, 'image/png', true).info.url!);
        await openWorkspaceFile(ORG, { path: paths[n]! });
        if (n === 1) await openWorkspaceFile(ORG, { path: paths[0]! });
      }
      expect(server.downloadUpload).toHaveBeenCalledTimes(3);
      await openWorkspaceFile(ORG, { path: paths[0]! });
      expect(server.downloadUpload).toHaveBeenCalledTimes(3);
      await openWorkspaceFile(ORG, { path: paths[1]! });
      expect(server.downloadUpload).toHaveBeenCalledTimes(4);
    });

    it('does not keep or give a file that opened while the workspace was locked', async () => {
      signIn();
      const key = await unlockWith();
      const { info } = server.put(await sealFile(PNG, key, ORG), 'a.png', 'image/png', true);
      const opening = openWorkspaceFile(ORG, { path: info.url! });
      lockWorkspace();
      await expect(opening).rejects.toThrow();
    });
  });
});
