/**
 * Page title and icon changes made while offline.
 *
 * - One entry per page waits in the `pageOutbox` store; a newer value replaces
 *   an older one.
 * - On reconnect the entries are sent oldest first. The last write wins: a
 *   value that another person set meanwhile is replaced.
 *
 * Every write takes an epoch (localWriteEpoch()) so nothing lands after a wipe.
 */

import { ApiError } from './api';
import { WORKSPACE_REFUSALS } from './offline-errors';
import { pagesService, type UpdatePageInput } from './pages.service';
import { openLocalDb, openLocalDbForWrite, type PageOutboxEntry } from './local-db';
import type { Page } from '@librediary/shared';

export type { PageOutboxEntry } from './local-db';

export type PagePatch = PageOutboxEntry['patch'];

/**
 * Time limit of a title or icon PATCH. It runs under the outbox lock, so a
 * request with no answer must not hold the lock for ever.
 */
export const PAGE_PATCH_TIMEOUT_MS = 15_000;

const PATCH_FIELDS = new Set(['title', 'icon']);

/** The fields of an update that have a value. */
function definedFields(input: UpdatePageInput): string[] {
  return Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .map(([field]) => field);
}

/** Whether an update changes the title and/or the icon, and nothing else. */
export function isPagePatch(input: UpdatePageInput): boolean {
  const fields = definedFields(input);
  return fields.length > 0 && fields.every((field) => PATCH_FIELDS.has(field));
}

const entryKey = (orgId: string, pageId: string) => `${orgId}/${pageId}`;

/** Now, but always later than `previous`: two changes can share a millisecond. */
function laterThan(previous: string | undefined): string {
  const after = previous ? Date.parse(previous) + 1 : 0;
  return new Date(Math.max(Date.now(), after)).toISOString();
}

/**
 * Add a change to the entry of the page. Resolves false when a wipe ran since
 * `epoch`: nothing was stored.
 * @throws when the patch holds anything but a title or an icon
 */
export async function queuePagePatch(
  userId: string,
  orgId: string,
  pageId: string,
  patch: PagePatch,
  epoch: number
): Promise<boolean> {
  if (!isPagePatch(patch)) {
    throw new Error(`Not a title or icon change: ${Object.keys(patch).join(', ')}`);
  }
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  const key = entryKey(orgId, pageId);
  const tx = db.transaction('pageOutbox', 'readwrite');
  const existing = await tx.store.get(key);
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined)
  ) as PagePatch;
  await tx.store.put({
    key,
    orgId,
    pageId,
    patch: { ...existing?.patch, ...changed },
    queuedAt: laterThan(existing?.queuedAt),
  });
  await tx.done;
  return true;
}

/** Queued changes of the user in all workspaces, oldest first. */
export async function listPagePatches(userId: string): Promise<PageOutboxEntry[]> {
  const db = await openLocalDb(userId);
  const all = await db.getAll('pageOutbox');
  return all.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

/**
 * The server now has newer values for the fields of `saved`: forget the queued
 * ones, so that a replay does not put an older value back.
 */
export async function discardPagePatchFields(
  userId: string,
  orgId: string,
  pageId: string,
  saved: PagePatch,
  epoch: number
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const tx = db.transaction('pageOutbox', 'readwrite');
  const entry = await tx.store.get(entryKey(orgId, pageId));
  if (entry) {
    const patch = { ...entry.patch };
    if (saved.title !== undefined) delete patch.title;
    if (saved.icon !== undefined) delete patch.icon;
    if (Object.keys(patch).length === 0) await tx.store.delete(entry.key);
    else await tx.store.put({ ...entry, patch });
  }
  await tx.done;
}

/** Remove a handled entry, unless it changed since it was read. */
async function removeUnchanged(userId: string, handled: PageOutboxEntry, epoch: number) {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const tx = db.transaction('pageOutbox', 'readwrite');
  const entry = await tx.store.get(handled.key);
  if (entry?.queuedAt === handled.queuedAt) await tx.store.delete(handled.key);
  await tx.done;
}

/**
 * Run while no other tab (or call) reads and sends the queue of this user. A
 * direct save takes it too, so a replay cannot overtake it with an older value.
 * Not re-entrant.
 */
export function withPageOutboxLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return run();
  return locks.request(`librediary:page-outbox:${userId}`, run);
}

/**
 * Server refusals after which a change can never be saved: the entry is
 * dropped and reported. Every other API error stops the replay.
 */
const PERMANENT_ERRORS = new Set([
  'NOT_FOUND',
  'FORBIDDEN',
  'VALIDATION_ERROR',
  // What PATCH page answers with
  'PAGE_NOT_FOUND',
  'PAGE_IN_TRASH',
  // The user can only view the page now
  'PAGE_READ_ONLY',
  ...WORKSPACE_REFUSALS,
]);

export interface PageReplayResult {
  /** Entries the server saved, with its answer. */
  sent: { entry: PageOutboxEntry; page: Page }[];
  /** Entries the server refused for good, with the error code. */
  dropped: { entry: PageOutboxEntry; code: string }[];
  /** The replay stopped early (network, session, wipe); the rest waits. */
  stopped: boolean;
}

type PatchOutcome = { kind: 'saved'; page: Page } | { kind: 'refused'; code: string };

/** Send one entry; null means "try later". A programmer error is thrown. */
async function sendEntry(entry: PageOutboxEntry): Promise<PatchOutcome | null> {
  try {
    const { page } = await pagesService.updatePage(entry.orgId, entry.pageId, entry.patch, {
      timeoutMs: PAGE_PATCH_TIMEOUT_MS,
    });
    return { kind: 'saved', page };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return PERMANENT_ERRORS.has(error.code) ? { kind: 'refused', code: error.code } : null;
  }
}

async function replayUnlocked(userId: string, epoch: number): Promise<PageReplayResult> {
  const result: PageReplayResult = { sent: [], dropped: [], stopped: false };
  for (const { key } of await listPagePatches(userId)) {
    const db = await openLocalDbForWrite(userId, epoch);
    if (!db) return { ...result, stopped: true };
    // Read again: a newer save can have changed or removed the entry
    const entry = await db.get('pageOutbox', key);
    if (!entry) continue;
    const outcome = await sendEntry(entry);
    if (!outcome) return { ...result, stopped: true };
    await removeUnchanged(userId, entry, epoch);
    if (outcome.kind === 'saved') result.sent.push({ entry, page: outcome.page });
    else result.dropped.push({ entry, code: outcome.code });
  }
  return result;
}

/**
 * Send every queued change of the user. One tab at a time does this. `onDone`
 * runs before the lock is free, so that its use of the answers cannot overtake
 * a newer save.
 */
export function replayPagePatches(
  userId: string,
  epoch: number,
  onDone?: (result: PageReplayResult) => Promise<void>
): Promise<PageReplayResult> {
  return withPageOutboxLock(userId, async () => {
    const result = await replayUnlocked(userId, epoch);
    await onDone?.(result);
    return result;
  });
}
