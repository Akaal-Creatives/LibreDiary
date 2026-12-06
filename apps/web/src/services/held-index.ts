/**
 * The list of copies that this device holds for pages that are live. A held copy shares no
 * history with the live page, so no cache record names it. This list lets the member find
 * it in the settings without opening every page. It lives in the `meta` store of the user's
 * local database, so it goes with the local data when the member signs out.
 */
import { localWriteEpoch, openLocalDb, openLocalDbForWrite } from './local-db';

const HELD_PREFIX = 'held-copy:';
const DRAFT_PREFIX = 'page-draft:';

export interface HeldEntry {
  orgId: string;
  pageId: string;
  /** A copy of the page, or an edit that never reached the server. */
  kind: 'copy' | 'draft';
  /** Epoch milliseconds: when the copy was found, or when the draft was started. */
  at: number;
}

const keyOf = (orgId: string, pageId: string) => `${HELD_PREFIX}${orgId}/${pageId}`;

/** Say that this device holds a copy of the page. The date of the first time stays. */
export async function markHeldCopy(userId: string, orgId: string, pageId: string): Promise<void> {
  const db = await openLocalDbForWrite(userId, localWriteEpoch());
  if (!db) return;
  const key = keyOf(orgId, pageId);
  if ((await db.get('meta', key)) === undefined) await db.put('meta', { at: Date.now() }, key);
}

export async function unmarkHeldCopy(userId: string, orgId: string, pageId: string): Promise<void> {
  const db = await openLocalDbForWrite(userId, localWriteEpoch());
  await db?.delete('meta', keyOf(orgId, pageId));
}

/** A draft id starts with the time it was made: "1765000000000-abc". */
function startedAt(draftId: string): number {
  const time = Number(draftId.split('-')[0]);
  return Number.isFinite(time) ? time : 0;
}

/** Every held copy and every unsent draft of the member on this device, newest first. */
export async function listHeld(userId: string): Promise<HeldEntry[]> {
  const db = await openLocalDb(userId);
  const found: HeldEntry[] = [];
  const copies = IDBKeyRange.bound(HELD_PREFIX, `${HELD_PREFIX}￿`);
  for (const key of await db.getAllKeys('meta', copies)) {
    const [orgId, pageId] = String(key).slice(HELD_PREFIX.length).split('/');
    const value = (await db.get('meta', key)) as { at?: number } | undefined;
    if (orgId && pageId) found.push({ orgId, pageId, kind: 'copy', at: value?.at ?? 0 });
  }
  const drafts = IDBKeyRange.bound(DRAFT_PREFIX, `${DRAFT_PREFIX}￿`);
  for (const key of await db.getAllKeys('meta', drafts)) {
    const [orgId, pageId, id] = String(key).slice(DRAFT_PREFIX.length).split('/');
    if (orgId && pageId && id) found.push({ orgId, pageId, kind: 'draft', at: startedAt(id) });
  }
  return found.sort((a, b) => b.at - a.at);
}
