import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import { ApiError } from '../api';
import { closeLocalDb, invalidateLocalWrites, localWriteEpoch } from '../local-db';
import { isSealedFile } from '@librediary/shared/utils';
import { generateKey, openFile } from '@librediary/shared/crypto';
import { oldEnvelope, PNG } from '@/test/encrypted-workspace';
import { openLocalDb } from '../local-db';
import { organizationsService } from '../organizations.service';

const { uploadFile } = vi.hoisted(() => ({ uploadFile: vi.fn() }));
vi.mock('../files.service', () => ({
  FileDownloadError: class extends Error {},
  filesService: { uploadFile },
}));
// secure-files knows the workspace only through this: here every workspace is plain
vi.mock('@/composables/useWorkspaceCipher', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  workspaceKeyState: async () => ({ kind: 'plain' }),
}));

import {
  listUploads,
  loadUploadBlob,
  pendingUploadId,
  pendingUploadSrc,
  queueUpload,
  removeUpload,
  replayUploads,
  type QueueKeys,
} from '../upload-offline';
import type { WorkspaceKey } from '../workspace-key';
import { WaitingForKeyError } from '@/composables/useWorkspaceCipher';

const USER = 'user-1';

const noKey = async () => null;
const first = (key: Uint8Array): WorkspaceKey => ({ key, keyEpoch: 1 });
const neverSeals: QueueKeys['sealAndSend'] = async () => {
  throw new Error('Nothing is sealed here');
};
/** A plain workspace. */
const plain: QueueKeys = {
  state: async () => ({ kind: 'plain' }),
  key: noKey,
  sealAndSend: neverSeals,
};
const locked: QueueKeys = {
  state: async () => ({ kind: 'locked' }),
  key: noKey,
  sealAndSend: neverSeals,
};
const unlocked = (key: Uint8Array): QueueKeys => ({
  state: async () => ({ kind: 'key', ...first(key) }),
  key: async () => first(key),
  sealAndSend: async (_orgId, seal, send) => send(await seal(first(key))),
});

function image(name = 'a.png', text = 'png-bytes'): File {
  return new File([text], name, { type: 'image/png' });
}

async function queue(id: string, key: Uint8Array | null = null, file = image()) {
  return queueUpload(USER, { id, orgId: 'org-1', pageId: null, file, key: key && first(key) });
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
    const blob = await loadUploadBlob(USER, 'img-00000001', noKey);
    expect(blob?.type).toBe('image/png');
    expect(await blob!.text()).toBe('png-bytes');
    expect(await loadUploadBlob(USER, 'not-queued', noKey)).toBeNull();
  });

  it('stores the ciphertext of an encrypted workspace, and shows it only when unlocked', async () => {
    const key = await generateKey();
    await queue('img-00000001', key);

    const [entry] = await listUploads(USER);
    expect(entry!.encrypted).toBe(true);
    expect(isSealedFile(entry!.data)).toBe(true);

    expect(await loadUploadBlob(USER, 'img-00000001', noKey)).toBeNull();
    const blob = await loadUploadBlob(USER, 'img-00000001', async () => first(key));
    expect(await blob!.text()).toBe('png-bytes');
  });

  it('refuses a blocked type of an encrypted workspace, which the server cannot see', async () => {
    const program = new File(
      [Uint8Array.from([0x4d, 0x5a, ...new Array<number>(80).fill(0)])],
      'a.png'
    );
    await expect(queue('img-00000001', await generateKey(), program)).rejects.toMatchObject({
      code: 'FILE_TYPE_NOT_ALLOWED',
    });
    expect(await listUploads(USER)).toEqual([]);
  });

  it('refuses to queue after a wipe started', async () => {
    const epoch = localWriteEpoch();
    invalidateLocalWrites();
    expect(
      await queueUpload(
        USER,
        { id: 'img-00000001', orgId: 'org-1', pageId: null, file: image(), key: null },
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

      const result = await replayUploads(USER, plain);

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

    describe('of an encrypted workspace', () => {
      let key: Uint8Array;
      const sentBytes = (call: number) =>
        (uploadFile.mock.calls[call]![1] as File).arrayBuffer().then((b) => new Uint8Array(b));

      beforeEach(async () => {
        key = await generateKey();
        uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });
      });

      /** Store an entry in the form of an earlier release. */
      async function queueOld(data: Uint8Array, encrypted: boolean) {
        const db = await openLocalDb(USER);
        await db.add('uploadOutbox', {
          id: 'img-00000001',
          orgId: 'org-1',
          pageId: null,
          name: 'a.png',
          type: 'image/png',
          data,
          encrypted,
          queuedAt: '2026-12-01T10:00:00.000Z',
        });
      }

      /** Lose the first answer, then try again; returns the bytes of both requests. */
      async function sendTwice() {
        uploadFile.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'down'));
        expect((await replayUploads(USER, unlocked(key))).stopped).toBe(true);
        expect((await replayUploads(USER, unlocked(key))).uploaded).toHaveLength(1);
        expect(uploadFile).toHaveBeenCalledTimes(2);
        return [await sentBytes(0), await sentBytes(1)] as const;
      }

      it('sends the stored ciphertext, the same on a retry, with the same key', async () => {
        await queue('img-00000001', key);
        const [entry] = await listUploads(USER);
        const [first, second] = await sendTwice();

        expect(first).toEqual(entry!.data);
        expect(second).toEqual(first);
        expect(new TextDecoder().decode(await openFile(first, key, 'org-1'))).toBe('png-bytes');
        expect(uploadFile.mock.calls.map((c) => [c[2], c[4]])).toEqual([
          [{ encrypted: true, keyEpoch: 1 }, 'img-00000001-sealed'],
          [{ encrypted: true, keyEpoch: 1 }, 'img-00000001-sealed'],
        ]);
      });

      it.each([
        ['an entry that an earlier release encrypted', true],
        ['a readable entry from before the workspace was encrypted', false],
      ])('seals %s one time and stores that before the first send', async (_name, encrypted) => {
        await queueOld(encrypted ? await oldEnvelope(PNG, key) : PNG, encrypted);
        let storedAtSend: Uint8Array | undefined;
        uploadFile.mockImplementationOnce(async () => {
          storedAtSend = (await listUploads(USER))[0]!.data;
          throw new ApiError('NETWORK_ERROR', 'down');
        });
        await replayUploads(USER, unlocked(key));
        await replayUploads(USER, unlocked(key));

        const first = await sentBytes(0);
        expect(isSealedFile(first)).toBe(true);
        expect(storedAtSend).toEqual(first);
        expect(await sentBytes(1)).toEqual(first);
        expect(await openFile(first, key, 'org-1')).toEqual(PNG);
      });

      it('shows the preview of an entry of an earlier release', async () => {
        await queueOld(await oldEnvelope(PNG, key), true);
        const blob = await loadUploadBlob(USER, 'img-00000001', async () => first(key));
        expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(PNG);
      });

      it('keeps an entry that the server refuses because it is not encrypted', async () => {
        // This tab does not know yet that an admin turned the encryption on
        setActivePinia(createPinia());
        vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
        vi.spyOn(organizationsService, 'getOrganization').mockRejectedValueOnce(
          new ApiError('NETWORK_ERROR', 'offline')
        );
        await queue('img-00000001');
        uploadFile.mockReset().mockRejectedValueOnce(new ApiError('FILE_NOT_ENCRYPTED', 'no'));
        expect(await replayUploads(USER, plain)).toMatchObject({ stopped: true, dropped: [] });
        expect(await listUploads(USER)).toHaveLength(1);
        // Not again while the answer is still that the workspace is plain
        expect(uploadFile).toHaveBeenCalledTimes(1);
      });

      it('sends the image readable after an owner turned the encryption off', async () => {
        await queue('img-00000001', key);
        await replayUploads(USER, { ...plain, key: async () => first(key) });
        expect(new TextDecoder().decode(await sentBytes(0))).toBe('png-bytes');
        expect(uploadFile.mock.calls[0]![2]).toEqual({});
      });

      it('waits when the encryption is off and this tab has no key', async () => {
        await queue('img-00000001', key);
        expect((await replayUploads(USER, plain)).stopped).toBe(true);
        expect(uploadFile).not.toHaveBeenCalled();
      });

      it('sends nothing to a workspace that this tab does not know, and goes on', async () => {
        await queue('img-00000001');
        await queue('img-00000002');
        let calls = 0;
        const result = await replayUploads(USER, {
          key: noKey,
          sealAndSend: neverSeals,
          state: async () => (calls++ === 0 ? { kind: 'unknown' } : { kind: 'plain' }),
        });
        expect(result.uploaded.map(({ id }) => id)).toEqual(['img-00000002']);
        expect(await listUploads(USER)).toHaveLength(2);
      });
    });

    it('retries with the same key after a lost response, so the server stores one file', async () => {
      await queue('img-00000001');
      uploadFile.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'down'));

      expect((await replayUploads(USER, plain)).stopped).toBe(true);
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });
      await replayUploads(USER, plain);

      expect(uploadFile.mock.calls.map((c) => c[4])).toEqual(['img-00000001', 'img-00000001']);
    });

    it('does not upload an entry again once it has its URL', async () => {
      await queue('img-00000001');
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });

      await replayUploads(USER, plain);
      await replayUploads(USER, plain);

      expect(uploadFile).toHaveBeenCalledTimes(1);
    });

    it('drops an image the server refuses for good and goes on', async () => {
      await queue('img-00000001', null, image('bad.png'));
      await queue('img-00000002', null, image('good.png'));
      uploadFile
        .mockRejectedValueOnce(new ApiError('FILE_TYPE_NOT_ALLOWED', 'no'))
        .mockResolvedValueOnce({ file: { id: 'f2', url: '/uploads/org-1/good.png' } });

      const result = await replayUploads(USER, plain);

      expect(result.dropped).toEqual([
        { entry: expect.objectContaining({ id: 'img-00000001' }), code: 'FILE_TYPE_NOT_ALLOWED' },
      ]);
      expect((await listUploads(USER)).map((e) => e.id)).toEqual(['img-00000002']);
    });

    it('stops at a server fault and keeps the rest', async () => {
      await queue('img-00000001');
      await queue('img-00000002');
      uploadFile.mockRejectedValueOnce(new ApiError('INTERNAL_ERROR', 'boom'));

      const result = await replayUploads(USER, plain);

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

      const result = await replayUploads(USER, plain);

      expect(result.dropped.map((d) => d.code)).toEqual([code]);
      expect(result.uploaded.map((e) => e.id)).toEqual(['img-00000002']);
      expect(result.stopped).toBe(false);
    });

    it.each(['NETWORK_ERROR', 'INTERNAL_ERROR', 'FILE_UPLOAD_IN_PROGRESS', 'UNAUTHORIZED'])(
      'stops on %s and keeps the entry',
      async (code) => {
        await queue('img-00000001');
        uploadFile.mockRejectedValueOnce(new ApiError(code, 'later'));

        const result = await replayUploads(USER, plain);

        expect(result).toMatchObject({ stopped: true, dropped: [] });
        expect(await listUploads(USER)).toHaveLength(1);
      }
    );

    it('stops without sending while an encrypted workspace is locked', async () => {
      await queue('img-00000001', await generateKey());

      const result = await replayUploads(USER, locked);

      expect(result.stopped).toBe(true);
      expect(uploadFile).not.toHaveBeenCalled();
    });

    it.each([
      ['has no key', locked],
      [
        'has a new key that this member cannot open yet',
        {
          ...unlocked(new Uint8Array(32).fill(7)),
          sealAndSend: async () => {
            throw new WaitingForKeyError();
          },
        } satisfies QueueKeys,
      ],
    ])('a workspace that %s does not hold up the images of another one', async (_why, waiting) => {
      await queue('img-00000001', new Uint8Array(32).fill(7));
      await queue('img-00000003', new Uint8Array(32).fill(7));
      await queueUpload(USER, {
        id: 'img-00000002',
        orgId: 'org-2',
        pageId: null,
        file: image(),
        key: null,
      });
      uploadFile.mockResolvedValue({ file: { id: 'f2', url: '/uploads/org-2/a.png' } });

      const state = vi.fn<QueueKeys['state']>(async (orgId) =>
        orgId === 'org-2' ? { kind: 'plain' } : waiting.state(orgId)
      );
      const result = await replayUploads(USER, { ...waiting, state });

      expect(result.uploaded.map((e) => e.id)).toEqual(['img-00000002']);
      // Two images wait, and their key was asked for one time
      expect(state.mock.calls.filter(([orgId]) => orgId === 'org-1')).toHaveLength(1);
      // The queue must try again later
      expect(result).toMatchObject({ stopped: true, dropped: [] });
      expect((await listUploads(USER)).find((e) => e.id === 'img-00000001')?.url).toBeUndefined();
    });

    it('does not treat a programmer error as a server answer', async () => {
      await queue('img-00000001');
      uploadFile.mockRejectedValueOnce(new TypeError('bug'));
      await expect(replayUploads(USER, plain)).rejects.toThrow('bug');
      expect(await listUploads(USER)).toHaveLength(1);
    });

    it('holds a Web Lock per user, so two tabs never upload the same image', async () => {
      const request = vi.fn((_name: string, fn: () => Promise<unknown>) => fn());
      vi.stubGlobal('navigator', { ...navigator, locks: { request } });
      await queue('img-00000001');
      uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org-1/a.png' } });

      await replayUploads(USER, plain);

      expect(request).toHaveBeenCalledWith('librediary:upload-outbox:user-1', expect.any(Function));
    });

    it('stops without sending when a wipe started', async () => {
      await queue('img-00000001');
      const epoch = localWriteEpoch();
      invalidateLocalWrites();

      expect((await replayUploads(USER, plain, epoch)).stopped).toBe(true);
      expect(uploadFile).not.toHaveBeenCalled();
    });
  });

  it('forgets an entry once the page shows its server URL', async () => {
    await queue('img-00000001');
    await removeUpload(USER, 'img-00000001');
    expect(await listUploads(USER)).toEqual([]);
  });
});
