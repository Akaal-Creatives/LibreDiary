import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  bodySavesSettled,
  listPageDrafts,
  queueBodySave,
  removePageDraft,
  saveFromBase,
  writePageDraft,
  type DraftTarget,
} from '../page-body';
import { openLocalDb } from '../local-db';
import type { Sealed } from '../workspace-key';
import { ApiError } from '../api';
import { WaitingForKeyError } from '@/composables/useWorkspaceCipher';

const flip = (data: Uint8Array) => data.map((byte) => byte ^ 0xff);
const cipher = {
  encrypt: async (d: Uint8Array) => ({ sealed: flip(d), keyEpoch: 1 }),
  decrypt: async ({ sealed }: Sealed<Uint8Array>) => flip(sealed),
};

const target = (over: Partial<DraftTarget> = {}): DraftTarget => ({
  userId: 'user-1',
  orgId: 'org-1',
  pageId: 'page-1',
  encrypted: false,
  cipher: async () => null,
  ...over,
});

beforeEach(async () => {
  await (await openLocalDb('user-1')).clear('meta');
});

describe('a save that failed', () => {
  const failWith = async (error: Error) => {
    const base = { revision: 3, stale: false };
    await expect(saveFromBase(base, () => Promise.reject(error))).rejects.toBe(error);
    return base;
  };

  it.each([
    new WaitingForKeyError(),
    // The server did not answer when the new share was asked for
    new ApiError('KEY_EPOCH_OUTDATED', 'Nothing was saved'),
  ])('for the key of the workspace can be sent again from the same text: %s', async (error) => {
    expect(await failWith(error)).toEqual({ revision: 3, stale: false });
  });

  it('because the page changed elsewhere is not sent again', async () => {
    const base = await failWith(new ApiError('CONTENT_CHANGED', 'Changed'));
    expect(base.stale).toBe(true);
    await expect(saveFromBase(base, async () => ({ contentRevision: 9 }))).rejects.toMatchObject({
      code: 'CONTENT_CHANGED',
    });
  });
});

describe('page drafts', () => {
  it('keeps one draft for each editor, for that page only', async () => {
    await writePageDraft(target(), 'a', '<p>one</p>');
    await writePageDraft(target(), 'b', '<p>two</p>');
    await writePageDraft(target({ pageId: 'page-10' }), 'c', '<p>other</p>');

    expect(await listPageDrafts(target())).toEqual([
      { id: 'a', html: '<p>one</p>' },
      { id: 'b', html: '<p>two</p>' },
    ]);
  });

  it.each([false, true])('keeps the revision a draft started from (encrypted: %s)', async (on) => {
    const t = target({ encrypted: on, cipher: async () => cipher });
    await writePageDraft(t, 'a', '<p>one</p>', 3);

    expect(await listPageDrafts(t)).toEqual([{ id: 'a', html: '<p>one</p>', revision: 3 }]);
  });

  it('does not remove a draft that is newer than the saved text', async () => {
    await writePageDraft(target(), 'a', '<p>newer</p>');
    await removePageDraft(target(), 'a', '<p>older</p>');
    expect(await listPageDrafts(target())).toHaveLength(1);

    await removePageDraft(target(), 'a', '<p>newer</p>');
    expect(await listPageDrafts(target())).toEqual([]);
  });

  it('writes no readable text for an encrypted workspace', async () => {
    const encrypted = target({ encrypted: true, cipher: async () => cipher });
    await writePageDraft(encrypted, 'a', '<p>secret</p>');

    const stored = await (await openLocalDb('user-1')).getAll('meta');
    expect(JSON.stringify(stored)).not.toContain('secret');
    expect(await listPageDrafts(encrypted)).toEqual([{ id: 'a', html: '<p>secret</p>' }]);
  });

  it('writes and reads nothing while the workspace is locked', async () => {
    await writePageDraft(target({ encrypted: true }), 'a', '<p>secret</p>');
    expect(await (await openLocalDb('user-1')).getAll('meta')).toEqual([]);

    await writePageDraft(target({ encrypted: true, cipher: async () => cipher }), 'b', '<p>x</p>');
    expect(await listPageDrafts(target({ encrypted: true }))).toEqual([]);
  });
});

describe('body save queue', () => {
  it('runs the saves of a page in order, also after a failure', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = queueBodySave('p', async () => {
      await new Promise<void>((resolve) => (release = resolve));
      order.push('first');
      throw new Error('offline');
    });
    const second = queueBodySave('p', async () => void order.push('second'));
    await Promise.resolve();
    release();

    await expect(first).rejects.toThrow('offline');
    await second;
    await bodySavesSettled('p');
    expect(order).toEqual(['first', 'second']);
  });
});
