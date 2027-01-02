/**
 * What a device keeps about the offline edits of a live page, in the `meta` store of the
 * user's local database. All of it goes with the local data when the member signs out.
 *
 * - The base: the state of the document at the last moment the device was fully in sync.
 *   Yjs garbage collection is on, so that state cannot be rebuilt later. Without it the
 *   check can only compare two copies, and asks.
 * - The gap: when the device lost the connection, and whether it was edited meanwhile, so
 *   that the 30 second rule can be applied after a reload.
 * - The held copy: the device copy of a page whose offline edits clash with the page. It
 *   stays until the member chose and the choice is in the page.
 *
 * In an encrypted workspace the base and the held copy are sealed with the workspace cipher
 * (the same rule as the encrypted copy of a page), and nothing is read or written while the
 * workspace is locked.
 */
import { localWriteEpoch, openLocalDb, openLocalDbForWrite, type LocalDb } from './local-db';
import type { DocCipher } from './local-ydoc';
import { FIRST_KEY_EPOCH } from './workspace-key';

export interface OfflineTarget {
  userId: string;
  orgId: string;
  pageId: string;
  /** The Yjs history of the live page: every record belongs to one history only. */
  lineage: string;
  /** Required for an encrypted workspace; null when the workspace is plain. */
  cipher: DocCipher | null;
}

/** The limit of D-26: a gap shorter than this needs no check. */
export const GAP_LIMIT_MS = 30_000;

const BASE_PREFIX = 'offline-base:';
const GAP_PREFIX = 'offline-gap:';
const HELD_PREFIX = 'offline-held:';

function assertIdPart(label: string, value: string): void {
  if (!value || /[\s/:@]/.test(value)) {
    throw new Error(`Invalid ${label} for an offline record: "${value}"`);
  }
}

function nameOf(target: Pick<OfflineTarget, 'orgId' | 'pageId' | 'lineage'>): string {
  assertIdPart('organisation id', target.orgId);
  assertIdPart('page id', target.pageId);
  assertIdPart('lineage', target.lineage);
  return `${target.orgId}/${target.pageId}@${target.lineage}`;
}

interface SealedState {
  sealed: boolean;
  data: Uint8Array;
  /** The number of the workspace key that sealed `data`. Absent: the first key. */
  keyEpoch?: number;
  at: number;
  /** A base only: the member could edit the page at that sync. It decides offline editing. */
  canEdit?: boolean;
}

async function seal(target: OfflineTarget, state: Uint8Array): Promise<SealedState> {
  if (!target.cipher) return { sealed: false, data: state, at: Date.now() };
  const { sealed, keyEpoch } = await target.cipher.encrypt(state);
  return { sealed: true, data: sealed, keyEpoch, at: Date.now() };
}

/** Null when the state is sealed and the workspace is locked, or the record is unreadable. */
async function unseal(target: OfflineTarget, stored: unknown): Promise<Uint8Array | null> {
  if (!isSealedState(stored)) return null;
  const data = bytesOf(stored.data);
  if (!stored.sealed) return data;
  const { keyEpoch = FIRST_KEY_EPOCH } = stored;
  return target.cipher ? target.cipher.decrypt({ sealed: data, keyEpoch }) : null;
}

function isSealedState(value: unknown): value is SealedState {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as SealedState).sealed === 'boolean' &&
    // Not `instanceof`: the bytes that IndexedDB returns may come from another realm
    ArrayBuffer.isView((value as SealedState).data)
  );
}

const bytesOf = (view: ArrayBufferView): Uint8Array =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

/** Tell the cache record of the page how many bytes its base takes (0 when there is none). */
async function recordBaseBytes(db: LocalDb, target: OfflineTarget, bytes: number): Promise<void> {
  const tx = db.transaction('cachedPages', 'readwrite');
  const key = `${target.orgId}/${target.pageId}`;
  const record = await tx.store.get(key);
  if (record && (record.lineage ?? null) === target.lineage) {
    await tx.store.put({ ...record, baseBytes: bytes }, key);
  }
  await tx.done;
}

/** Keep the state as the base of the page for this device. Writes nothing after a wipe. */
export async function writeBase(
  target: OfflineTarget,
  state: Uint8Array,
  canEdit: boolean,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const sealed = { ...(await seal(target, state)), canEdit };
  const db = await openLocalDbForWrite(target.userId, epoch);
  if (!db) return;
  await db.put('meta', sealed, `${BASE_PREFIX}${nameOf(target)}`);
  await recordBaseBytes(db, target, sealed.data.byteLength);
}

/** The base, or null: none was kept, or the workspace is locked. */
export async function readBase(target: OfflineTarget): Promise<Uint8Array | null> {
  const db = await openLocalDb(target.userId);
  return unseal(target, await db.get('meta', `${BASE_PREFIX}${nameOf(target)}`));
}

/**
 * Whether a base is kept, and whether the member could edit the page at that sync. It opens
 * nothing and needs no key: a page that was never in sync on this device has no base, and
 * stays read-only offline.
 */
export async function baseAllowsEditing(target: Omit<OfflineTarget, 'cipher'>): Promise<boolean> {
  const db = await openLocalDb(target.userId);
  const stored = await db.get('meta', `${BASE_PREFIX}${nameOf(target)}`);
  return isSealedState(stored) && stored.canEdit === true;
}

/** Whether a base is kept. It opens nothing and needs no key. */
export async function hasBase(target: Omit<OfflineTarget, 'cipher'>): Promise<boolean> {
  const db = await openLocalDb(target.userId);
  return (await db.get('meta', `${BASE_PREFIX}${nameOf(target)}`)) !== undefined;
}

/** The gap of a device that lost its connection to a live page. */
export interface Gap {
  /** Epoch milliseconds: when the connection was lost. */
  since: number;
  /** The device copy was edited after that. */
  edited: boolean;
}

export async function writeGap(
  target: Pick<OfflineTarget, 'userId' | 'orgId' | 'pageId' | 'lineage'>,
  gap: Gap,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(target.userId, epoch);
  await db?.put('meta', gap, `${GAP_PREFIX}${nameOf(target)}`);
}

export async function readGap(
  target: Pick<OfflineTarget, 'userId' | 'orgId' | 'pageId' | 'lineage'>
): Promise<Gap | null> {
  const db = await openLocalDb(target.userId);
  const stored = (await db.get('meta', `${GAP_PREFIX}${nameOf(target)}`)) as
    Partial<Gap> | undefined;
  if (!stored || typeof stored.since !== 'number' || !Number.isFinite(stored.since)) return null;
  return { since: stored.since, edited: stored.edited === true };
}

export async function clearGap(
  target: Pick<OfflineTarget, 'userId' | 'orgId' | 'pageId' | 'lineage'>,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(target.userId, epoch);
  await db?.delete('meta', `${GAP_PREFIX}${nameOf(target)}`);
}

/**
 * Whether the gap needs the check: it lasted longer than the limit, up to `now`. A gap that
 * is unknown counts as long, because the check proves the simple cases at once and asks
 * only about a block that both sides changed.
 */
export function gapNeedsCheck(gap: Gap | null, now: number): boolean {
  if (!gap) return true;
  return now - gap.since > GAP_LIMIT_MS;
}

/** The device copy of a page whose offline edits clash with the page, and the base it had. */
export interface HeldOffline {
  device: Uint8Array;
  base: Uint8Array | null;
  at: number;
}

interface StoredHeld {
  device: SealedState;
  base: SealedState | null;
}

export async function writeHeldOffline(
  target: OfflineTarget,
  held: { device: Uint8Array; base: Uint8Array | null },
  epoch: number = localWriteEpoch()
): Promise<void> {
  const stored: StoredHeld = {
    device: await seal(target, held.device),
    base: held.base ? await seal(target, held.base) : null,
  };
  const db = await openLocalDbForWrite(target.userId, epoch);
  await db?.put('meta', stored, `${HELD_PREFIX}${nameOf(target)}`);
}

export async function readHeldOffline(target: OfflineTarget): Promise<HeldOffline | null> {
  const db = await openLocalDb(target.userId);
  const stored = (await db.get('meta', `${HELD_PREFIX}${nameOf(target)}`)) as
    Partial<StoredHeld> | undefined;
  if (!stored || !isSealedState(stored.device)) return null;
  const device = await unseal(target, stored.device);
  if (!device) return null;
  const base = stored.base ? await unseal(target, stored.base) : null;
  return { device, base, at: stored.device.at };
}

/** Every page of the workspace that has a held offline copy on this device. */
export async function listHeldOffline(
  userId: string
): Promise<{ orgId: string; pageId: string; lineage: string }[]> {
  const db = await openLocalDb(userId);
  const range = IDBKeyRange.bound(HELD_PREFIX, `${HELD_PREFIX}￿`);
  return (await db.getAllKeys('meta', range)).flatMap((key) => {
    const [ids, lineage] = String(key).slice(HELD_PREFIX.length).split('@');
    const [orgId, pageId] = (ids ?? '').split('/');
    return orgId && pageId && lineage ? [{ orgId, pageId, lineage }] : [];
  });
}

export async function removeHeldOffline(
  target: Pick<OfflineTarget, 'userId' | 'orgId' | 'pageId' | 'lineage'>,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const db = await openLocalDbForWrite(target.userId, epoch);
  await db?.delete('meta', `${HELD_PREFIX}${nameOf(target)}`);
}

/**
 * Remove the base and the gap of one copy of a page: they go with the local copy. The held
 * copy stays, because it may be the only place that holds the text of the member.
 */
export async function removeBaseAndGap(
  db: LocalDb,
  target: Pick<OfflineTarget, 'orgId' | 'pageId' | 'lineage'>
): Promise<void> {
  const name = nameOf(target);
  await db.delete('meta', `${BASE_PREFIX}${name}`);
  await db.delete('meta', `${GAP_PREFIX}${name}`);
}
