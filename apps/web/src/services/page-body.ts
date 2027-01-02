/**
 * Safety net for the page body, which is saved as htmlContent over REST.
 *
 * - Saves of one page run in order, and a reload waits for them.
 * - A save names the revision its text was made from. After a refusal, nothing
 *   more is sent from that text.
 * - A draft of every edit is kept on this device until the server has it. A
 *   draft is never applied by itself: the saved text may be newer.
 *
 * Drafts live in the `meta` store of the user's local database, encrypted for
 * an encrypted workspace. Without the key nothing is written or read.
 */

import { isStaleBodyRefusal } from '@/utils/readOnly';
import { ApiError } from './api';
import { localWriteEpoch, openLocalDb, openLocalDbForWrite } from './local-db';
import type { DocCipher } from './local-ydoc';
import { FIRST_KEY_EPOCH } from './workspace-key';

const PAGE_DRAFT_PREFIX = 'page-draft:';

const saves = new Map<string, Promise<unknown>>();

/** Run `save` after the earlier saves of the page. Rejects when `save` does. */
export function queueBodySave(pageId: string, save: () => Promise<unknown>): Promise<unknown> {
  const run = (saves.get(pageId) ?? Promise.resolve()).then(save);
  // The next save and a reload go on after a failure; the caller gets it
  const settled = run.catch(() => undefined);
  saves.set(pageId, settled);
  return run;
}

export function bodySavesSettled(pageId: string): Promise<unknown> {
  return saves.get(pageId) ?? Promise.resolve();
}

/** What the text in one loaded editor was made from. */
export interface BodyBase {
  revision: number;
  /** The server refused it: the stored body is no longer the one loaded. */
  stale: boolean;
}

/** Send text made from `base`, and move `base` to the answer. */
export async function saveFromBase(
  base: BodyBase,
  send: (expectedRevision: number) => Promise<{ contentRevision: number }>
): Promise<void> {
  if (base.stale) throw new ApiError('CONTENT_CHANGED', 'The page changed elsewhere');
  try {
    base.revision = (await send(base.revision)).contentRevision;
  } catch (error) {
    base.stale = isStaleBodyRefusal(error);
    throw error;
  }
}

export interface DraftTarget {
  userId: string;
  orgId: string;
  pageId: string;
  /** The workspace is encrypted: `cipher` is then required. */
  encrypted: boolean;
  cipher: () => Promise<DocCipher | null>;
}

export interface PageDraft {
  /** One per editor that was opened, so a later one never replaces it. */
  id: string;
  html: string;
  /** The contentRevision the text started from. Older drafts have none. */
  revision?: number;
}

/** `keyEpoch`: the number of the workspace key that sealed it. Absent: the first key. */
type StoredDraft = ({ html: string } | { sealed: Uint8Array; keyEpoch?: number }) & {
  revision?: number;
};

const prefixOf = ({ orgId, pageId }: DraftTarget) => `${PAGE_DRAFT_PREFIX}${orgId}/${pageId}/`;

// Writes and removals run in the order they were asked for
let writes: Promise<unknown> = Promise.resolve();

function inOrder<T>(task: () => Promise<T>): Promise<T> {
  const run = writes.then(task);
  writes = run.catch(() => undefined);
  return run;
}

async function readDraft(target: DraftTarget, stored: StoredDraft): Promise<string | null> {
  if ('html' in stored) return stored.html;
  const cipher = await target.cipher();
  if (!cipher) return null;
  const { sealed, keyEpoch = FIRST_KEY_EPOCH } = stored;
  return new TextDecoder().decode(await cipher.decrypt({ sealed, keyEpoch }));
}

export function writePageDraft(
  target: DraftTarget,
  id: string,
  html: string,
  revision?: number
): Promise<void> {
  const epoch = localWriteEpoch();
  return inOrder(async () => {
    let stored: StoredDraft = { html };
    if (target.encrypted) {
      const cipher = await target.cipher();
      if (!cipher) return;
      stored = await cipher.encrypt(new TextEncoder().encode(html));
    }
    const db = await openLocalDbForWrite(target.userId, epoch);
    const draft = revision === undefined ? stored : { ...stored, revision };
    await db?.put('meta', draft, `${prefixOf(target)}${id}`);
  });
}

/** Remove a draft. With `savedHtml`, only when the draft holds exactly that. */
export function removePageDraft(target: DraftTarget, id: string, savedHtml?: string) {
  const epoch = localWriteEpoch();
  return inOrder(async () => {
    const db = await openLocalDbForWrite(target.userId, epoch);
    if (!db) return;
    const key = `${prefixOf(target)}${id}`;
    if (savedHtml !== undefined) {
      const stored = (await db.get('meta', key)) as StoredDraft | undefined;
      if (!stored || (await readDraft(target, stored)) !== savedHtml) return;
    }
    await db.delete('meta', key);
  });
}

export function listPageDrafts(target: DraftTarget): Promise<PageDraft[]> {
  return inOrder(async () => {
    const db = await openLocalDb(target.userId);
    const prefix = prefixOf(target);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    const drafts: PageDraft[] = [];
    for (const key of await db.getAllKeys('meta', range)) {
      const stored = (await db.get('meta', key)) as StoredDraft;
      const html = await readDraft(target, stored);
      if (html === null) continue;
      const { revision } = stored;
      drafts.push({
        id: key.slice(prefix.length),
        html,
        ...(revision !== undefined && { revision }),
      });
    }
    return drafts;
  });
}
