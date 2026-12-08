/**
 * Offline cache of pages and workspace navigation data.
 *
 * - Every page opened in this browser keeps a local copy (local-ydoc.ts) and
 *   a record in `cachedPages`. When the copies take more than the size limit,
 *   the least recently opened ones are deleted first. A page that is open in
 *   any tab of this browser is not deleted.
 * - A page the user keeps offline is never deleted. Keeping a page is refused
 *   when the kept pages alone would take more than the limit, and the limit
 *   cannot be set below the size of the kept pages.
 * - Kept pages can still grow past the limit, through an edit or an update from
 *   the server. None is deleted: the user gets a warning (stores/offline.ts).
 *   The other copies are still deleted.
 * - The page tree and the favourites are kept per workspace in `snapshots`,
 *   without htmlContent, so the sidebar works offline.
 *
 * The settings belong to this device, not to the account: localStorage.
 */

import type { Page, PageWithChildren } from '@librediary/shared';
import type { FavoriteWithPage } from './pages.service';
import {
  localWriteAllowed,
  localWriteEpoch,
  openLocalDb,
  openLocalDbForWrite,
  type CachedPageRecord,
} from './local-db';
import type * as Y from 'yjs';
import {
  deleteLocalDoc,
  openLocalDoc,
  type LocalDocPersistence,
  type LocalDocTarget,
} from './local-ydoc';

export const OFFLINE_SETTINGS_STORAGE_KEY = 'librediary:offline-settings';

const MB = 1024 * 1024;
export const CACHE_LIMIT_OPTIONS_MB = [10, 25, 50, 100, 250] as const;

export interface OfflineSettings {
  /** Size limit of the local page copies, in bytes. */
  cacheLimitBytes: number;
  /** Refresh kept pages from the server when the app starts or reconnects. */
  autoSync: boolean;
}

export const DEFAULT_OFFLINE_SETTINGS: Readonly<OfflineSettings> = {
  cacheLimitBytes: 50 * MB,
  autoSync: true,
};

/** Keeping the page would put the kept pages over the size limit. */
export class OfflineCacheFullError extends Error {
  constructor() {
    super('The kept pages would take more than the offline cache limit');
    this.name = 'OfflineCacheFullError';
  }
}

function isValidLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function loadOfflineSettings(): OfflineSettings {
  const raw = localStorage.getItem(OFFLINE_SETTINGS_STORAGE_KEY);
  if (!raw) return { ...DEFAULT_OFFLINE_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<OfflineSettings>;
    return {
      cacheLimitBytes: isValidLimit(parsed.cacheLimitBytes)
        ? parsed.cacheLimitBytes
        : DEFAULT_OFFLINE_SETTINGS.cacheLimitBytes,
      autoSync:
        typeof parsed.autoSync === 'boolean' ? parsed.autoSync : DEFAULT_OFFLINE_SETTINGS.autoSync,
    };
  } catch {
    // A damaged value: use the defaults and overwrite it on the next save.
    return { ...DEFAULT_OFFLINE_SETTINGS };
  }
}

function saveOfflineSettings(settings: OfflineSettings): void {
  localStorage.setItem(OFFLINE_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

export function setAutoSync(autoSync: boolean): OfflineSettings {
  const settings = { ...loadOfflineSettings(), autoSync };
  saveOfflineSettings(settings);
  return settings;
}

/**
 * Set the size limit and evict down to it.
 * @throws OfflineCacheFullError when the kept pages take more than `bytes`
 */
export async function setCacheLimit(userId: string, bytes: number): Promise<OfflineSettings> {
  if (!isValidLimit(bytes)) throw new Error(`Invalid cache limit: ${bytes}`);
  const records = await listCachedPages(userId);
  if (keptBytes(records) > bytes) throw new OfflineCacheFullError();
  const settings = { ...loadOfflineSettings(), cacheLimitBytes: bytes };
  saveOfflineSettings(settings);
  await enforceCacheLimit(userId);
  return settings;
}

// ===========================================
// Page records
// ===========================================

export async function listCachedPages(userId: string, orgId?: string): Promise<CachedPageRecord[]> {
  const db = await openLocalDb(userId);
  return orgId ? db.getAllFromIndex('cachedPages', 'byOrg', orgId) : db.getAll('cachedPages');
}

/** What a copy takes on the device: the document, and the base kept for its offline check. */
const sizeOf = (record: CachedPageRecord) => record.bytes + (record.baseBytes ?? 0);

function keptBytes(records: CachedPageRecord[]): number {
  return records.filter((r) => r.kept).reduce((sum, r) => sum + sizeOf(r), 0);
}

export function totalBytes(records: CachedPageRecord[]): number {
  return records.reduce((sum, r) => sum + sizeOf(r), 0);
}

/**
 * Keep a page offline, or stop keeping it. The page must have a local copy:
 * open it or download it first. `epoch`: when the caller's operation started
 * (localWriteEpoch()); nothing is written if a wipe ran since.
 * @throws OfflineCacheFullError when keeping it would put the kept pages over the limit
 */
export async function setPageKept(
  userId: string,
  orgId: string,
  pageId: string,
  kept: boolean,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const key = `${orgId}/${pageId}`;
  const tx = db.transaction('cachedPages', 'readwrite');
  const record = await tx.store.get(key);
  if (!record) {
    tx.abort();
    await tx.done.catch(() => undefined);
    throw new Error(`Page ${pageId} has no local copy to keep`);
  }
  if (kept && !record.kept) {
    const all = await tx.store.getAll();
    if (keptBytes(all) + sizeOf(record) > loadOfflineSettings().cacheLimitBytes) {
      tx.abort();
      await tx.done.catch(() => undefined);
      throw new OfflineCacheFullError();
    }
  }
  await tx.store.put({ ...record, kept }, key);
  await tx.done;
  if (!kept) await enforceCacheLimit(userId, epoch);
}

/**
 * Delete the least recently opened copies until the total is within the
 * limit. Kept pages and open pages are never deleted: pages open in any tab,
 * or in this tab only when the browser has no Web Locks.
 * @returns the records that were deleted
 */
export async function enforceCacheLimit(
  userId: string,
  epoch: number = localWriteEpoch()
): Promise<CachedPageRecord[]> {
  if (!localWriteAllowed(epoch)) return [];
  const limit = loadOfflineSettings().cacheLimitBytes;
  const records = await listCachedPages(userId);
  let total = totalBytes(records);
  const candidates = records
    // A copy with text the page lacks is the only place that text lives
    .filter((r) => !r.kept && !r.localOnly)
    .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);

  const evicted: CachedPageRecord[] = [];
  for (const record of candidates) {
    if (total <= limit) break;
    // A wipe deletes everything anyway; do not reopen the database after it.
    if (!(await openLocalDbForWrite(userId, epoch))) break;
    // False: open in another tab. Its bytes stay in the total.
    if (!(await deleteLocalDoc(userId, record, epoch))) continue;
    total -= sizeOf(record);
    evicted.push(record);
  }
  return evicted;
}

/**
 * Say whether the copy of a page holds text or annotations that the page lacks. Such a
 * copy is never evicted. Only the copy that the record names is marked.
 * @returns false when the record names another copy or none
 */
export async function markCopyLocalOnly(
  userId: string,
  orgId: string,
  pageId: string,
  lineage: string | null,
  localOnly: boolean,
  epoch: number = localWriteEpoch()
): Promise<boolean> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  const key = `${orgId}/${pageId}`;
  const tx = db.transaction('cachedPages', 'readwrite');
  const record = await tx.store.get(key);
  if (!record || (record.lineage ?? null) !== lineage) {
    await tx.done;
    return false;
  }
  const { localOnly: _was, ...rest } = record;
  await tx.store.put(localOnly ? { ...rest, localOnly: true } : rest, key);
  await tx.done;
  return true;
}

/**
 * openLocalDoc() plus the size limit: applied after the open (this page is
 * now the most recent) and again after the close, when the page's real size
 * is recorded. A failed limit check only logs: the copy itself is fine.
 */
export async function openCachedDoc(
  doc: Y.Doc,
  target: LocalDocTarget
): Promise<LocalDocPersistence> {
  const persistence = await openLocalDoc(doc, target);
  const enforce = () =>
    enforceCacheLimit(target.userId).catch((error: unknown) => {
      console.warn('Failed to apply the offline cache limit:', error);
    });
  void enforce();
  return {
    key: persistence.key,
    stop: () => persistence.stop(),
    destroy: async () => {
      await persistence.destroy();
      await enforce();
    },
  };
}

// ===========================================
// Workspace snapshots
// ===========================================

type CachedPage = Omit<Page, 'htmlContent'>;
type CachedTreeNode = CachedPage & { children: CachedTreeNode[] };

function stripPage<T extends Page>(page: T): Omit<T, 'htmlContent'> {
  // htmlContent is the page body. In an encrypted workspace it is decrypted
  // in memory, so it must never be written to disk. The Yjs copy holds the body.
  const { htmlContent: _htmlContent, ...rest } = page;
  return rest;
}

function stripTree(nodes: PageWithChildren[]): CachedTreeNode[] {
  return nodes.map((node) => ({ ...stripPage(node), children: stripTree(node.children ?? []) }));
}

async function putSnapshot(userId: string, key: string, value: unknown): Promise<void> {
  const db = await openLocalDbForWrite(userId, localWriteEpoch());
  if (!db) return;
  await db.put('snapshots', value, key);
}

export function saveTreeSnapshot(
  userId: string,
  orgId: string,
  tree: PageWithChildren[]
): Promise<void> {
  return putSnapshot(userId, `${orgId}/tree`, stripTree(tree));
}

export async function loadTreeSnapshot(
  userId: string,
  orgId: string
): Promise<PageWithChildren[] | null> {
  const db = await openLocalDb(userId);
  const value = await db.get('snapshots', `${orgId}/tree`);
  // Pages from the snapshot have no htmlContent: the page view fetches it,
  // or reads the local Yjs copy offline.
  return Array.isArray(value) ? (value as PageWithChildren[]) : null;
}

export function saveFavoritesSnapshot(
  userId: string,
  orgId: string,
  favorites: FavoriteWithPage[]
): Promise<void> {
  const value = favorites.map((fav) => ({ ...fav, page: stripPage(fav.page) }));
  return putSnapshot(userId, `${orgId}/favorites`, value);
}

export async function loadFavoritesSnapshot(
  userId: string,
  orgId: string
): Promise<FavoriteWithPage[] | null> {
  const db = await openLocalDb(userId);
  const value = await db.get('snapshots', `${orgId}/favorites`);
  return Array.isArray(value) ? (value as FavoriteWithPage[]) : null;
}
