import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  bodySavesSettled,
  listPageDrafts,
  queueBodySave,
  removePageDraft,
  writePageDraft,
  type DraftTarget,
} from '../page-body';
import { openLocalDb } from '../local-db';

const flip = (data: Uint8Array) => data.map((byte) => byte ^ 0xff);
const cipher = {
  encrypt: async (d: Uint8Array) => flip(d),
  decrypt: async (d: Uint8Array) => flip(d),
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
