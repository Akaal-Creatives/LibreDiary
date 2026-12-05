/**
 * Local persistence of page Yjs documents, so a page can be opened and edited
 * offline and its edits sync when the connection comes back.
 *
 * - Plain workspaces: y-indexeddb, one database per page, named
 *   `librediary:ydoc:{userId}:{orgId}/{pageId}`.
 * - Encrypted workspaces (decision D1): one snapshot per page in the user's
 *   local database (`encryptedDocs` store), encrypted with the workspace key.
 *   Without the key (workspace locked) nothing is read or written.
 *
 * Every open persistence is held in a registry, so that wipeLocalData() can
 * stop them all before it deletes the databases. A database with an open
 * connection cannot be deleted.
 *
 * The registry knows this tab only. For other tabs, an open persistence also
 * holds a shared Web Lock, and deleteLocalDoc() needs the exclusive one.
 * Without Web Locks (old browsers) only this tab is protected.
 */

import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { deleteDB } from 'idb';
import {
  LOCAL_DB_PREFIX,
  localWriteAllowed,
  localWriteEpoch,
  openLocalDb,
  openLocalDbForWrite,
  type CachedPageRecord,
} from './local-db';

/** meta-store key prefix that records each y-indexeddb database name. */
export const YDOC_DB_META_PREFIX = 'ydoc-db:';

/** Delay before an encrypted snapshot is written after the last change. */
export const ENCRYPTED_SAVE_DELAY_MS = 500;

export interface DocCipher {
  encrypt(data: Uint8Array): Promise<Uint8Array>;
  decrypt(data: Uint8Array): Promise<Uint8Array>;
}

export interface LocalDocTarget {
  userId: string;
  orgId: string;
  pageId: string;
  /** Required for an encrypted workspace; null when the workspace is plain. */
  cipher: DocCipher | null;
}

export interface LocalDocPersistence {
  /** `{orgId}/{pageId}` */
  readonly key: string;
  /**
   * Write pending changes, then release the database and the document lock.
   * The promise resolves when both are free.
   */
  destroy(): Promise<void>;
  /**
   * Stop at once (synchronously): cancel pending writes and write nothing
   * more. The promise resolves when the database connection and the document
   * lock are released.
   */
  stop(): Promise<void>;
}

const open = new Set<LocalDocPersistence>();

const WIPED_WHILE_OPENING = 'Local data was wiped while the page opened';

function pageKey(orgId: string, pageId: string): string {
  return `${orgId}/${pageId}`;
}

/** A local copy of this page is open in this tab (an editor or a download). */
export function isLocalDocOpen(orgId: string, pageId: string): boolean {
  const key = pageKey(orgId, pageId);
  return [...open].some((p) => p.key === key);
}

/**
 * Record that a page was opened, or measured. Keeps the `kept` flag. Writes
 * nothing when a wipe ran since `epoch`.
 */
async function recordPage(
  userId: string,
  record: Omit<CachedPageRecord, 'kept' | 'lastOpenedAt'> & { lastOpenedAt?: number },
  epoch: number
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const key = pageKey(record.orgId, record.pageId);
  const tx = db.transaction('cachedPages', 'readwrite');
  const old = await tx.store.get(key);
  await tx.store.put(
    {
      ...record,
      lastOpenedAt: record.lastOpenedAt ?? old?.lastOpenedAt ?? Date.now(),
      kept: old?.kept ?? false,
    },
    key
  );
  await tx.done;
}

function docBytes(doc: Y.Doc): number {
  return Y.encodeStateAsUpdate(doc).byteLength;
}

function assertIdPart(label: string, value: string): void {
  if (!value || /[\s/:]/.test(value)) {
    throw new Error(`Invalid ${label} for a local document: "${value}"`);
  }
}

export function ydocDbName(userId: string, orgId: string, pageId: string): string {
  assertIdPart('user id', userId);
  assertIdPart('organisation id', orgId);
  assertIdPart('page id', pageId);
  return `${LOCAL_DB_PREFIX}ydoc:${userId}:${orgId}/${pageId}`;
}

/** Name of the Web Lock that marks the local copy of a page as open. */
export function docLockName(userId: string, orgId: string, pageId: string): string {
  assertIdPart('user id', userId);
  assertIdPart('organisation id', orgId);
  assertIdPart('page id', pageId);
  return `${LOCAL_DB_PREFIX}doc-open:${userId}:${orgId}/${pageId}`;
}

/** The Web Locks of this browser; null when it has none. */
function webLocks(): LockManager | null {
  return (typeof navigator === 'undefined' ? null : navigator.locks) ?? null;
}

/** Releases a document lock; resolves when the lock is free. */
type ReleaseLock = () => Promise<void>;

/** Take the shared lock of an open document. Resolves once it is granted. */
async function holdDocLock(locks: LockManager, name: string): Promise<ReleaseLock> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let grant!: () => void;
  const granted = new Promise<void>((resolve) => (grant = resolve));
  const done = locks.request(name, { mode: 'shared' }, () => {
    grant();
    return released;
  });
  // `done` settles first only when the request itself fails.
  await Promise.race([granted, done]);
  return async () => {
    release();
    await done;
  };
}

class PlainDocPersistence implements LocalDocPersistence {
  private markStopped!: () => void;
  /** Resolves when stop() is first called. */
  readonly stopCalled = new Promise<void>((resolve) => (this.markStopped = resolve));

  constructor(
    readonly key: string,
    private readonly idb: IndexeddbPersistence,
    private readonly measure: (bytes: number) => Promise<void>,
    private readonly release: ReleaseLock
  ) {}

  private closed: Promise<void> | null = null;

  stop(): Promise<void> {
    if (!this.closed) {
      open.delete(this);
      this.markStopped();
      // y-indexeddb writes each update as it happens; close() lets the
      // pending writes finish.
      this.closed = this.idb
        .destroy()
        .catch(() => undefined)
        .then(this.release);
    }
    return this.closed;
  }

  async destroy(): Promise<void> {
    if (this.closed) return this.closed;
    const bytes = docBytes(this.idb.doc);
    try {
      await this.measure(bytes);
    } finally {
      await this.stop();
    }
  }
}

class EncryptedDocPersistence implements LocalDocPersistence {
  private stopped = false;
  private closed: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private readonly onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (origin === this || this.stopped) return;
    this.schedule();
  };

  constructor(
    private readonly doc: Y.Doc,
    private readonly userId: string,
    readonly key: string,
    private readonly cipher: DocCipher,
    private readonly measure: (bytes: number) => Promise<void>,
    private readonly release: ReleaseLock
  ) {}

  async load(): Promise<void> {
    const db = await openLocalDb(this.userId);
    const stored = await db.get('encryptedDocs', this.key);
    if (this.stopped) return;
    if (stored) {
      const update = await this.cipher.decrypt(stored);
      if (this.stopped) return;
      Y.applyUpdate(this.doc, update, this);
    }
    this.doc.on('update', this.onUpdate);
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.queueSave();
    }, ENCRYPTED_SAVE_DELAY_MS);
  }

  /** Take the state now (the doc may be destroyed next) and save it in order. */
  private queueSave(): void {
    const state = Y.encodeStateAsUpdate(this.doc);
    this.saving = this.saving.then(() => this.save(state));
  }

  private async save(state: Uint8Array): Promise<void> {
    if (this.stopped) return;
    const sealed = await this.cipher.encrypt(state);
    // A lock zeroes the key while encrypt() runs: never write that result.
    if (this.stopped) return;
    const db = await openLocalDb(this.userId);
    if (this.stopped) return;
    await db.put('encryptedDocs', sealed, this.key);
    await this.measure(state.byteLength);
  }

  stop(): Promise<void> {
    this.stopped = true;
    open.delete(this);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.doc.off('update', this.onUpdate);
    // The shared local database stays open; wipeLocalData() closes it.
    this.closed ??= this.release();
    return this.closed;
  }

  async destroy(): Promise<void> {
    if (this.closed) return this.closed;
    this.doc.off('update', this.onUpdate);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.queueSave();
    }
    try {
      await this.saving;
    } finally {
      await this.stop();
    }
  }
}

/**
 * Load the local state of a page into `doc` and keep it saved. Resolves after
 * the local state is applied, so the caller can connect to the server next.
 */
export async function openLocalDoc(
  doc: Y.Doc,
  target: LocalDocTarget
): Promise<LocalDocPersistence> {
  const { userId, orgId, pageId } = target;
  const lockName = docLockName(userId, orgId, pageId);
  const epoch = localWriteEpoch();
  const locks = webLocks();
  // Before anything is read or written: this waits while another tab deletes
  // the copy.
  const release = locks ? await holdDocLock(locks, lockName) : () => Promise.resolve();

  let persistence: LocalDocPersistence | null = null;
  try {
    // A wipe that ran during the wait did not see this copy: open nothing.
    if (!localWriteAllowed(epoch)) throw new Error(WIPED_WHILE_OPENING);
    await startPersistence(doc, target, epoch, release, (started) => {
      persistence = started;
      open.add(started);
    });
    await recordPage(
      userId,
      {
        orgId,
        pageId,
        encrypted: !!target.cipher,
        bytes: docBytes(doc),
        lastOpenedAt: Date.now(),
      },
      epoch
    );
  } catch (error) {
    // TypeScript does not see the assignment inside the callback.
    const started = persistence as LocalDocPersistence | null;
    await (started ? started.stop() : release());
    throw error;
  }
  if (!persistence) throw new Error('The local copy opened without a persistence');
  return persistence;
}

/**
 * Make the persistence of one page and load its stored state. `register` gets
 * it as soon as it exists, so that a wipe or a failure can stop it.
 */
async function startPersistence(
  doc: Y.Doc,
  { userId, orgId, pageId, cipher }: LocalDocTarget,
  epoch: number,
  release: ReleaseLock,
  register: (persistence: LocalDocPersistence) => void
): Promise<void> {
  const key = pageKey(orgId, pageId);
  const encrypted = !!cipher;
  const measure = (bytes: number) => recordPage(userId, { orgId, pageId, encrypted, bytes }, epoch);

  if (cipher) {
    const encryptedCopy = new EncryptedDocPersistence(doc, userId, key, cipher, measure, release);
    register(encryptedCopy);
    await encryptedCopy.load();
    return;
  }

  // Record the name first, so a wipe on a browser without
  // indexedDB.databases() can still find this database.
  const name = ydocDbName(userId, orgId, pageId);
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) throw new Error(WIPED_WHILE_OPENING);
  await db.put('meta', true, `${YDOC_DB_META_PREFIX}${name}`);
  // A wipe during that write did not see this database: do not create it.
  if (!localWriteAllowed(epoch)) throw new Error(WIPED_WHILE_OPENING);

  const idb = new IndexeddbPersistence(name, doc);
  const copy = new PlainDocPersistence(key, idb, measure, release);
  register(copy);
  // whenSynced never settles when the database fails to open, so race it
  // against the open itself. It also never settles when stop() runs first.
  await Promise.race([
    idb.whenSynced,
    copy.stopCalled,
    idb._db.then(() => new Promise<never>(() => {})),
  ]);
  if (!localWriteAllowed(epoch)) {
    // The wipe may have listed the databases before this one appeared.
    await copy.stop();
    await deleteDB(name);
    throw new Error(WIPED_WHILE_OPENING);
  }
}

/**
 * Delete the local copy of a page and its cache record. Leaves a page that is
 * open, in this tab or another: y-indexeddb closes itself when its database is
 * deleted, so the open editor would stop saving.
 * @returns true when the copy was deleted
 */
export async function deleteLocalDoc(
  userId: string,
  record: CachedPageRecord,
  epoch: number = localWriteEpoch()
): Promise<boolean> {
  const { orgId, pageId } = record;
  if (isLocalDocOpen(orgId, pageId)) return false;
  const locks = webLocks();
  if (!locks) return removeLocalDoc(userId, record, epoch);
  return locks.request(
    docLockName(userId, orgId, pageId),
    { mode: 'exclusive', ifAvailable: true },
    // No lock: a tab has the page open.
    async (lock) => (lock ? removeLocalDoc(userId, record, epoch) : false)
  );
}

async function removeLocalDoc(
  userId: string,
  record: CachedPageRecord,
  epoch: number
): Promise<boolean> {
  const { orgId, pageId } = record;
  const key = pageKey(orgId, pageId);
  // After a wipe there is nothing left to delete: do not reopen the database.
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  if (record.encrypted) {
    await db.delete('encryptedDocs', key);
  } else {
    const name = ydocDbName(userId, orgId, pageId);
    await deleteDB(name);
    await db.delete('meta', `${YDOC_DB_META_PREFIX}${name}`);
  }
  await db.delete('cachedPages', key);
  return true;
}

/**
 * Stop every open persistence synchronously, then wait for their database
 * connections to close. Called by wipeLocalData() before it deletes.
 */
export async function stopAllLocalDocs(): Promise<void> {
  await Promise.all([...open].map((p) => p.stop()));
}
