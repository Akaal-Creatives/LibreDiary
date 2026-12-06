import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { listHeld, markHeldCopy, unmarkHeldCopy } from '../held-index';
import { writePageDraft, type DraftTarget } from '../page-body';
import { openLocalDb } from '../local-db';

const target = (pageId: string): DraftTarget => ({
  userId: 'user-1',
  orgId: 'org-1',
  pageId,
  encrypted: false,
  cipher: async () => null,
});

beforeEach(async () => {
  await (await openLocalDb('user-1')).clear('meta');
});

describe('the list of held copies', () => {
  it('lists a held copy and a draft, and forgets a copy that was handled', async () => {
    await markHeldCopy('user-1', 'org-1', 'page-a');
    await writePageDraft(target('page-b'), `${Date.now()}-abc`, '<p>x</p>', 3);
    const found = await listHeld('user-1');
    expect(found.map((entry) => [entry.pageId, entry.kind]).sort()).toEqual([
      ['page-a', 'copy'],
      ['page-b', 'draft'],
    ]);
    await unmarkHeldCopy('user-1', 'org-1', 'page-a');
    expect((await listHeld('user-1')).map((entry) => entry.pageId)).toEqual(['page-b']);
  });

  it('keeps the first date when the same copy is marked again', async () => {
    await markHeldCopy('user-1', 'org-1', 'page-a');
    const first = (await listHeld('user-1'))[0]!.at;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await markHeldCopy('user-1', 'org-1', 'page-a');
    expect((await listHeld('user-1'))[0]!.at).toBe(first);
  });

  it('lists nothing for another member of the same browser', async () => {
    await markHeldCopy('user-1', 'org-1', 'page-a');
    expect(await listHeld('user-2')).toEqual([]);
  });
});
