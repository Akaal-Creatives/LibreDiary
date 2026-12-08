import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError } from '../api';
import { closeLocalDb, invalidateLocalWrites, localWriteEpoch } from '../local-db';
import type { DocCipher } from '../local-ydoc';

const { uploadFile } = vi.hoisted(() => ({ uploadFile: vi.fn() }));
vi.mock('../files.service', () => ({ filesService: { uploadFile } }));

import {
  listUploads,
  loadUploadBlob,
  pendingUploadId,
  pendingUploadSrc,
  queueUpload,
  removeUpload,
  replayUploads,
} from '../upload-offline';

const USER = 'user-1';

/** A cipher that flips every byte: easy to see that stored bytes are not the plain ones. */
const flip: DocCipher = {
  encrypt: async (data) => data.map((b) => b ^ 0xff),
  decrypt: async (data) => data.map((b) => b ^ 0xff),
};
const noCipher = async () => null;

function image(name = 'a.png', text = 'png-bytes'): File {
  return new File([text], name, { type: 'image/png' });
}

async function queue(id: string, cipher: DocCipher | null = null, file = image()) {
  return queueUpload(USER, { id, orgId: 'org-1', pageId: null, file, cipher });
}

describe('upload-offline', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    uploadFile.mockReset();
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  it('reads the queue id back from a placeholder src and refuses any other src', () => {
    expect(pendingUploadId(pendingUploadSrc('abc-123'))).toBe('abc-123');
    expect(pendingUploadId('/uploads/org-1/a.png')).toBeNull();
    expect(pendingUploadId('pending-upload:')).toBeNull();
    expect(pendingUploadId(undefined)).toBeNull();
  });

  it('keeps the bytes and gives them back as an image', async () => {
    await queue('img-00000001');
    const blob = await loadUploadBlob(USER, 'img-00000001', noCipher);
    expect(blob?.type).toBe('image/png');
    expect(await blob!.text()).toBe('png-bytes');
    expect(await loadUploadBlob(USER, 'not-queued', noCipher)).toBeNull();
  });

  it('stores the bytes of an encrypted workspace encrypted, and reads them only when unlocked', async () => {
    await queue('img-00000001', flip);

    const [entry] = await listUploads(USER);
    expect(entry!.encrypted).toBe(true);
    expect(new TextDecoder().decode(entry!.data)).not.toBe('png-bytes');

    expect(await loadUploadBlob(USER, 'img-00000001', noCipher)).toBeNull();
    const blob = await loadUploadBlob(USER, 'img-00000001', async () => flip);
    expect(await blob!.text()).toBe('png-bytes');
  });

  it('refuses to queue after a wipe started', async () => {
    const epoch = localWriteEpoch();
    invalidateLocalWrites();
    expect(
      await queueUpload(
        USER,
        { id: 'img-00000001', orgId: 'org-1', pageId: null, file: image(), cipher: null },
        epoch
      )
    ).toBe(false);
    expect(await listUploads(USER)).toEqual([]);
  });

  describe('replayUploads', () => {
    it('uploads oldest first with the queue id as the key and keeps the URL for the page', async () => {
      await queue('img-00000001', null, image('first.png'));
      await queue('img-00000002', null, image('second.png'));
      uploadFile
        .mockResolvedValueOnce({ file: { id: 'f1', url: '/uploads/org-1/first.png' } })
        .mockResolvedValueOnce({ file: { id: 'f2', url: '/uploads/org-1/second.png' } });

      const result = await replayUploads(USER, noCipher);

      expect(uploadFile.mock.calls.map((c) => [c[1].name, c[4]])).toEqual([
        ['first.png', 'img-00000001'],
        ['second.png', 'img-00000002'],
      ]);
      expect(result).toMatchObject({ stopped: false, dropped: [] });
      expect((await listUploads(USER)).map((e) => e.url)).toEqual([
        '/uploads/org-1/first.png',
        '/uploads/org-1/second.png',
      ]);
    });

    it('sends the plain bytes of an encrypted entry', async () => {
      await queue('img-00000001', flip);
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });

      await replayUploads(USER, async () => flip);

      expect(await (uploadFile.mock.calls[0]![1] as File).text()).toBe('png-bytes');
    });

    it('retries with the same key after a lost response, so the server stores one file', async () => {
      await queue('img-00000001');
      uploadFile.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'down'));

      expect((await replayUploads(USER, noCipher)).stopped).toBe(true);
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });
      await replayUploads(USER, noCipher);

      expect(uploadFile.mock.calls.map((c) => c[4])).toEqual(['img-00000001', 'img-00000001']);
    });

    it('does not upload an entry again once it has its URL', async () => {
      await queue('img-00000001');
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });

      await replayUploads(USER, noCipher);
      await replayUploads(USER, noCipher);

      expect(uploadFile).toHaveBeenCalledTimes(1);
    });

    it('drops an image the server refuses for good and goes on', async () => {
      await queue('img-00000001', null, image('bad.png'));
      await queue('img-00000002', null, image('good.png'));
      uploadFile
        .mockRejectedValueOnce(new ApiError('FILE_TYPE_NOT_ALLOWED', 'no'))
        .mockResolvedValueOnce({ file: { id: 'f2', url: '/uploads/org-1/good.png' } });

      const result = await replayUploads(USER, noCipher);

      expect(result.dropped).toEqual([
        { entry: expect.objectContaining({ id: 'img-00000001' }), code: 'FILE_TYPE_NOT_ALLOWED' },
      ]);
      expect((await listUploads(USER)).map((e) => e.id)).toEqual(['img-00000002']);
    });

    it('stops at a server fault and keeps the rest', async () => {
      await queue('img-00000001');
      await queue('img-00000002');
      uploadFile.mockRejectedValueOnce(new ApiError('INTERNAL_ERROR', 'boom'));

      const result = await replayUploads(USER, noCipher);

      expect(result.stopped).toBe(true);
      expect(uploadFile).toHaveBeenCalledTimes(1);
      expect(await listUploads(USER)).toHaveLength(2);
    });

    it.each([
      'ORG_NOT_FOUND',
      'NOT_ORG_MEMBER',
      'INSUFFICIENT_ROLE',
      'NO_FILE',
      'PAGE_READ_ONLY',
      // The page was purged while the image waited in the queue
      'PAGE_NOT_FOUND',
    ])('drops an image refused with %s, reports it and sends the next one', async (code) => {
      await queue('img-00000001');
      await queue('img-00000002');
      uploadFile
        .mockRejectedValueOnce(new ApiError(code, 'no'))
        .mockResolvedValueOnce({ file: { id: 'f2', url: '/uploads/org-1/a.png' } });

      const result = await replayUploads(USER, noCipher);

      expect(result.dropped.map((d) => d.code)).toEqual([code]);
      expect(result.uploaded.map((e) => e.id)).toEqual(['img-00000002']);
      expect(result.stopped).toBe(false);
    });

    it.each(['NETWORK_ERROR', 'INTERNAL_ERROR', 'FILE_UPLOAD_IN_PROGRESS', 'UNAUTHORIZED'])(
      'stops on %s and keeps the entry',
      async (code) => {
        await queue('img-00000001');
        uploadFile.mockRejectedValueOnce(new ApiError(code, 'later'));

        const result = await replayUploads(USER, noCipher);

        expect(result).toMatchObject({ stopped: true, dropped: [] });
        expect(await listUploads(USER)).toHaveLength(1);
      }
    );

    it('stops without sending while an encrypted workspace is locked', async () => {
      await queue('img-00000001', flip);

      const result = await replayUploads(USER, noCipher);

      expect(result.stopped).toBe(true);
      expect(uploadFile).not.toHaveBeenCalled();
    });

    it('does not treat a programmer error as a server answer', async () => {
      await queue('img-00000001');
      uploadFile.mockRejectedValueOnce(new TypeError('bug'));
      await expect(replayUploads(USER, noCipher)).rejects.toThrow('bug');
      expect(await listUploads(USER)).toHaveLength(1);
    });

    it('holds a Web Lock per user, so two tabs never upload the same image', async () => {
      const request = vi.fn((_name: string, fn: () => Promise<unknown>) => fn());
      vi.stubGlobal('navigator', { ...navigator, locks: { request } });
      await queue('img-00000001');
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });

      await replayUploads(USER, noCipher);

      expect(request).toHaveBeenCalledWith('librediary:upload-outbox:user-1', expect.any(Function));
    });

    it('stops without sending when a wipe started', async () => {
      await queue('img-00000001');
      const epoch = localWriteEpoch();
      invalidateLocalWrites();

      expect((await replayUploads(USER, noCipher, epoch)).stopped).toBe(true);
      expect(uploadFile).not.toHaveBeenCalled();
    });
  });

  it('forgets an entry once the page shows its server URL', async () => {
    await queue('img-00000001');
    await removeUpload(USER, 'img-00000001');
    expect(await listUploads(USER)).toEqual([]);
  });
});
