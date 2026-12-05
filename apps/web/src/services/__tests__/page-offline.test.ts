import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError } from '../api';
import { closeLocalDb, invalidateLocalWrites, localWriteEpoch } from '../local-db';

const { updatePage } = vi.hoisted(() => ({ updatePage: vi.fn() }));
vi.mock('../pages.service', () => ({ pagesService: { updatePage } }));

import {
  PAGE_PATCH_TIMEOUT_MS,
  discardPagePatchFields,
  isPagePatch,
  listPagePatches,
  queuePagePatch,
  replayPagePatches,
  withPageOutboxLock,
} from '../page-offline';

const USER = 'user-1';

function queue(pageId: string, patch: { title?: string; icon?: string | null }) {
  return queuePagePatch(USER, 'org-1', pageId, patch, localWriteEpoch());
}

const replay = () => replayPagePatches(USER, localWriteEpoch());
const serverPage = (id: string) => ({ page: { id } });
const patches = async () => (await listPagePatches(USER)).map((e) => e.patch);

describe('page-offline', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    updatePage.mockReset().mockImplementation(async (_org, id: string) => serverPage(id));
  });

  afterEach(async () => {
    await closeLocalDb();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('accepts only a title and/or icon change as a page patch', () => {
    expect(isPagePatch({ title: 'A' })).toBe(true);
    expect(isPagePatch({ icon: null })).toBe(true);
    expect(isPagePatch({ title: 'A', htmlContent: undefined })).toBe(true);
    expect(isPagePatch({})).toBe(false);
    expect(isPagePatch({ title: 'A', htmlContent: '<p></p>' })).toBe(false);
    expect(isPagePatch({ coverUrl: null })).toBe(false);
    expect(isPagePatch({ isPublic: true })).toBe(false);
    expect(isPagePatch({ publicSlug: 'x' })).toBe(false);
  });

  it('refuses to queue anything else', async () => {
    await expect(queue('p1', { htmlContent: '<p>secret</p>' } as never)).rejects.toThrow();
    expect(await listPagePatches(USER)).toEqual([]);
  });

  it('keeps one entry per page with the title and the icon', async () => {
    await queue('p1', { title: 'A' });
    await queue('p1', { icon: '🌱' });

    const entries = await listPagePatches(USER);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'org-1/p1', orgId: 'org-1', pageId: 'p1' });
    expect(entries[0]!.patch).toEqual({ title: 'A', icon: '🌱' });
    expect(new Date(entries[0]!.queuedAt).toISOString()).toBe(entries[0]!.queuedAt);
  });

  it('replaces the first title with a second one and keeps an icon', async () => {
    await queue('p1', { title: 'A', icon: '🌱' });
    await queue('p1', { title: 'B', icon: undefined });
    expect(await patches()).toEqual([{ title: 'B', icon: '🌱' }]);
  });

  it('sends one PATCH per page, oldest first, and empties the queue', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T10:00:00.000Z'));
    await queue('p2', { title: 'Two' });
    vi.setSystemTime(new Date('2026-12-05T10:00:01.000Z'));
    await queue('p1', { title: 'One' });
    vi.setSystemTime(new Date('2026-12-05T10:00:02.000Z'));
    await queue('p1', { icon: null });

    const result = await replay();

    expect(updatePage.mock.calls).toEqual([
      ['org-1', 'p2', { title: 'Two' }, { timeoutMs: PAGE_PATCH_TIMEOUT_MS }],
      ['org-1', 'p1', { title: 'One', icon: null }, { timeoutMs: PAGE_PATCH_TIMEOUT_MS }],
    ]);
    expect(result.sent.map((s) => s.page.id)).toEqual(['p2', 'p1']);
    expect(result.stopped).toBe(false);
    expect(await listPagePatches(USER)).toEqual([]);
  });

  it.each(['NETWORK_ERROR', 'UNAUTHORIZED', 'INTERNAL_SERVER_ERROR'])(
    'stops on %s and keeps the entries',
    async (code) => {
      await queue('p1', { title: 'A' });
      await queue('p2', { title: 'B' });
      updatePage.mockRejectedValue(new ApiError(code, 'no'));

      const result = await replay();

      expect(result).toEqual({ sent: [], dropped: [], stopped: true });
      expect(updatePage).toHaveBeenCalledTimes(1);
      expect(await listPagePatches(USER)).toHaveLength(2);
    }
  );

  it.each([
    'NOT_FOUND',
    'FORBIDDEN',
    'VALIDATION_ERROR',
    'PAGE_NOT_FOUND',
    'PAGE_IN_TRASH',
    'PAGE_READ_ONLY',
    'ORG_NOT_FOUND',
    'NOT_ORG_MEMBER',
    'INSUFFICIENT_ROLE',
  ])('drops the entry on %s, reports it and goes on', async (code) => {
    await queue('p1', { title: 'A' });
    await queue('p2', { title: 'B' });
    updatePage.mockRejectedValueOnce(new ApiError(code, 'no'));

    const result = await replay();

    expect(result.dropped.map((d) => d.code)).toEqual([code]);
    expect(result.sent).toHaveLength(1);
    expect(await listPagePatches(USER)).toEqual([]);
  });

  it('throws an error that is not from the API and keeps the entry', async () => {
    await queue('p1', { title: 'A' });
    updatePage.mockRejectedValue(new TypeError('bug'));
    await expect(replay()).rejects.toThrow('bug');
    expect(await patches()).toEqual([{ title: 'A' }]);
  });

  it('keeps an entry that changed while its PATCH was in flight', async () => {
    // A frozen clock: both writes happen in the same millisecond
    vi.useFakeTimers({ toFake: ['Date'] });
    await queue('p1', { title: 'A' });
    updatePage.mockImplementationOnce(async () => {
      await queue('p1', { title: 'B' });
      return serverPage('p1');
    });

    await replay();
    expect(await patches()).toEqual([{ title: 'B' }]);

    await replay();
    expect(updatePage).toHaveBeenLastCalledWith('org-1', 'p1', { title: 'B' }, expect.anything());
    expect(await listPagePatches(USER)).toEqual([]);
  });

  it('does not send fields that a newer save removed during the run', async () => {
    await queue('p1', { title: 'A' });
    await queue('p2', { title: 'old', icon: '🌱' });
    updatePage.mockImplementationOnce(async () => {
      await discardPagePatchFields(USER, 'org-1', 'p2', { title: 'new' }, localWriteEpoch());
      return serverPage('p1');
    });

    await replay();

    expect(updatePage).toHaveBeenLastCalledWith('org-1', 'p2', { icon: '🌱' }, expect.anything());
  });

  it('removes the entry when no field is left', async () => {
    await queue('p1', { title: 'old' });
    await discardPagePatchFields(USER, 'org-1', 'p1', { title: 'new' }, localWriteEpoch());
    expect(await listPagePatches(USER)).toEqual([]);
  });

  it('queues nothing after a wipe started', async () => {
    const epoch = localWriteEpoch();
    invalidateLocalWrites();
    expect(await queuePagePatch(USER, 'org-1', 'p1', { title: 'A' }, epoch)).toBe(false);
    expect(await listPagePatches(USER)).toEqual([]);
  });

  it('sends and removes nothing for a replay that started before a wipe', async () => {
    await queue('p1', { title: 'A' });
    const epoch = localWriteEpoch();
    invalidateLocalWrites();

    expect((await replayPagePatches(USER, epoch)).stopped).toBe(true);
    expect(updatePage).not.toHaveBeenCalled();
    expect(await listPagePatches(USER)).toHaveLength(1);
  });

  it('removes nothing when the wipe ran while the PATCH was in flight', async () => {
    await queue('p1', { title: 'A' });
    updatePage.mockImplementationOnce(async () => {
      invalidateLocalWrites();
      return serverPage('p1');
    });

    await replay();

    expect(await listPagePatches(USER)).toHaveLength(1);
  });

  it('runs the replay under a Web Lock per user', async () => {
    const request = vi.fn(async (_name: string, run: () => Promise<unknown>) => run());
    vi.stubGlobal('navigator', { locks: { request } });
    await replay();
    expect(request).toHaveBeenCalledWith('librediary:page-outbox:user-1', expect.any(Function));
  });

  it('hands the result over before it frees the lock', async () => {
    let tail: Promise<unknown> = Promise.resolve();
    const request = (_name: string, run: () => Promise<unknown>) => {
      const next = tail.then(run);
      tail = next.catch(() => undefined);
      return next;
    };
    vi.stubGlobal('navigator', { locks: { request } });
    await queue('p1', { title: 'A' });
    const order: string[] = [];

    const run = replayPagePatches(USER, localWriteEpoch(), async (result) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(`applied ${result.sent.length}`);
    });
    const save = withPageOutboxLock(USER, async () => void order.push('newer save'));
    await Promise.all([run, save]);

    expect(order).toEqual(['applied 1', 'newer save']);
  });

  it('keeps the queue over a close and a new open', async () => {
    await queue('p1', { title: 'A' });
    await closeLocalDb();
    expect(await patches()).toEqual([{ title: 'A' }]);
  });
});
