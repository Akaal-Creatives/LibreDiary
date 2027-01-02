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
import { removeBaseAndGap } from './offline-base';
import {
  LOCAL_DB_PREFIX,
  localWriteAllowed,
  localWriteEpoch,
  openLocalDb,
  openLocalDbForWrite,
  type LocalDb,
  type CachedPageRecord,
  type StoredCopy,
} from './local-db';
import { FIRST_KEY_EPOCH, type Sealed } from './workspace-key';

/** meta-store key prefix that records each y-indexeddb database name. */
export const YDOC_DB_META_PREFIX = 'ydoc-db:';
/** meta-store key prefix: this encrypted copy holds an edit that the server did not confirm. */
const UNSENT_META_PREFIX = 'doc-unsent:';

/** Delay before an encrypted snapshot is written after the last change. */
export const ENCRYPTED_SAVE_DELAY_MS = 500;

export interface DocCipher {
  /** Seal with the present key. The number belongs to the result: keep both, in one write. */
  encrypt(data: Uint8Array): Promise<Sealed<Uint8Array>>;
  /** Open with the key that the number names. */
  decrypt(data: Sealed<Uint8Array>): Promise<Uint8Array>;
}

export interface LocalDocTarget {
  userId: string;
  orgId: string;
  pageId: string;
  /** Required for an encrypted workspace; null when the workspace is plain. */
  cipher: DocCipher | null;
  /**
   * The Yjs history of a live (SYNCED) page. A copy is kept for one history only, so
   * that it can never be merged into another. Absent: the copy of a page that is not live.
   */
  lineage?: string | null;
}

export interface LocalDocPersistence {
  /** `{orgId}/{pageId}`, then `@{lineage}` for a copy of a live page */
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
  /** The document holds something that is not in the copy yet. */
  readonly hasUnsaved: boolean;
  /** Write what is unsaved now, with no wait for the next edit. */
  save(): Promise<void>;
  /**
   * The copy holds an edit of this device that the server did not confirm. It is kept with the
   * copy, for the next visit. Only an encrypted copy has it.
   */
  readonly unsent: boolean;
  setUnsent(unsent: boolean): void;
}

/** The same copy, with more to do after it is closed. */
export function withAfterClose(
  copy: LocalDocPersistence,
  after: () => Promise<unknown>
): LocalDocPersistence {
  return {
    key: copy.key,
    stop: () => copy.stop(),
    destroy: async () => {
      await copy.destroy();
      await after();
    },
    get hasUnsaved() {
      return copy.hasUnsaved;
    },
    save: () => copy.save(),
    get unsent() {
      return copy.unsent;
    },
    setUnsent: (unsent) => copy.setUnsent(unsent),
  };
}

const open = new Set<LocalDocPersistence>();

const WIPED_WHILE_OPENING = 'Local data was wiped while the page opened';

function pageKey(orgId: string, pageId: string): string {
  return `${orgId}/${pageId}`;
}

/** The key of one copy of a page: the page, and the history it belongs to. */
export function copyKey(orgId: string, pageId: string, lineage?: string | null): string {
  assertIdPart('lineage', lineage ?? 'none');
  return lineage ? `${pageKey(orgId, pageId)}@${lineage}` : pageKey(orgId, pageId);
}

/** A local copy of this page, of any history, is open in this tab (an editor or a download). */
export function isLocalDocOpen(orgId: string, pageId: string): boolean {
  const key = pageKey(orgId, pageId);
  return [...open].some((p) => p.key === key || p.key.startsWith(`${key}@`));
}

/** This copy of the page, of this history only, is open in this tab. */
function isLocalCopyOpen(orgId: string, pageId: string, lineage?: string | null): boolean {
  const key = copyKey(orgId, pageId, lineage);
  return [...open].some((p) => p.key === key);
}

/**
 * Record that a page was opened, or measured. Keeps the `kept` flag. Writes
 * nothing when a wipe ran since `epoch`.
 */
async function recordPage(
  userId: string,
  record: Omit<CachedPageRecord, 'kept' | 'lastOpenedAt' | 'localOnly'> & {
    lastOpenedAt?: number;
  },
  epoch: number
): Promise<void> {
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  const key = pageKey(record.orgId, record.pageId);
  const tx = db.transaction('cachedPages', 'readwrite');
  const old = await tx.store.get(key);
  // A flag about the content of one copy belongs to that copy only
  const sameCopy = (old?.lineage ?? null) === (record.lineage ?? null);
  await tx.store.put(
    {
      ...record,
      lastOpenedAt: record.lastOpenedAt ?? old?.lastOpenedAt ?? Date.now(),
      kept: old?.kept ?? false,
      ...(sameCopy && old?.localOnly && { localOnly: true }),
      ...(sameCopy && old?.baseBytes && { baseBytes: old.baseBytes }),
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

export function ydocDbName(
  userId: string,
  orgId: string,
  pageId: string,
  lineage?: string | null
): string {
  assertIdPart('user id', userId);
  assertIdPart('organisation id', orgId);
  assertIdPart('page id', pageId);
  return `${LOCAL_DB_PREFIX}ydoc:${userId}:${copyKey(orgId, pageId, lineage)}`;
}

/** Name of the Web Lock that marks the local copy of a page as open. */
export function docLockName(
  userId: string,
  orgId: string,
  pageId: string,
  lineage?: string | null
): string {
  assertIdPart('user id', userId);
  assertIdPart('organisation id', orgId);
  assertIdPart('page id', pageId);
  return `${LOCAL_DB_PREFIX}doc-open:${userId}:${copyKey(orgId, pageId, lineage)}`;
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

  // y-indexeddb writes each update as it happens, and nothing of this kind is sealed
  readonly hasUnsaved = false;
  readonly unsent = false;
  save = () => Promise.resolve();
  setUnsent = () => undefined;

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

/** A copy from the first key is stored as it always was: the bytes alone. */
const copyToStore = ({ sealed, keyEpoch }: Sealed<Uint8Array>): StoredCopy =>
  keyEpoch === FIRST_KEY_EPOCH ? sealed : { sealed, keyEpoch };

const storedCopy = (stored: StoredCopy): Sealed<Uint8Array> =>
  'keyEpoch' in stored ? stored : { sealed: stored, keyEpoch: FIRST_KEY_EPOCH };

class EncryptedDocPersistence implements LocalDocPersistence {
  private stopped = false;
  private closed: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  /** Counts the changes of the document: all, those in a save, and those in the copy. */
  private changes = 0;
  private queuedChanges = 0;
  private savedChanges = 0;
  unsent = false;
  /** What the database says about `unsent`, or will say after the writes that run. */
  private unsentOnDisk = false;
  private forgetting: Promise<void> = Promise.resolve();
  private readonly onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (origin === this || this.stopped) return;
    this.changes += 1;
    this.schedule();
  };

  constructor(
    private readonly doc: Y.Doc,
    private readonly userId: string,
    readonly key: string,
    private readonly storeKey: string,
    private readonly cipher: DocCipher,
    private readonly epoch: number,
    private readonly measure: (bytes: number) => Promise<void>,
    private readonly release: ReleaseLock
  ) {}

  async load(): Promise<void> {
    const db = await openLocalDb(this.userId);
    const stored = await db.get('encryptedDocs', this.storeKey);
    if (this.stopped) return;
    if (stored) {
      const update = await this.cipher.decrypt(storedCopy(stored));
      if (this.stopped) return;
      Y.applyUpdate(this.doc, update, this);
      this.unsent = (await db.get('meta', this.unsentKey)) === true;
      this.unsentOnDisk = this.unsent;
      if (this.stopped) return;
    }
    this.doc.on('update', this.onUpdate);
  }

  private get unsentKey(): string {
    return `${UNSENT_META_PREFIX}${this.storeKey}`;
  }

  get hasUnsaved(): boolean {
    return this.savedChanges < this.changes;
  }

  async save(): Promise<void> {
    if (this.stopped) return;
    this.saveRest();
    await this.saving;
  }

  /** Save what no save has yet: it waits for the timer, or its save failed. */
  private saveRest(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.queuedChanges < this.changes) this.queueSave();
  }

  setUnsent(unsent: boolean): void {
    this.unsent = unsent;
    // True goes to the database with the edit itself, in one transaction
    if (unsent || !this.unsentOnDisk) return;
    this.forgetting = this.forgetUnsent().catch((error: unknown) => {
      // The next visit then shows the page as not synced until it syncs
      console.warn('Failed to note that the server has the edits of a page:', error);
    });
  }

  private async forgetUnsent(): Promise<void> {
    // Also after stop(): a lock that waited for the server ends the copy at this moment. Not
    // after a wipe, which the epoch tells
    const db = await openLocalDbForWrite(this.userId, this.epoch);
    if (!db || this.unsent) return;
    this.unsentOnDisk = false;
    await db.delete('meta', this.unsentKey);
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
    const { changes } = this;
    this.queuedChanges = changes;
    // A save that failed does not stop this one: it has the whole state
    const write = () => this.write(state, changes);
    this.saving = this.saving.then(write, write);
    this.saving.catch((error: unknown) => {
      this.queuedChanges = this.savedChanges;
      console.warn('Failed to save the encrypted copy of a page:', error);
    });
  }

  private async write(state: Uint8Array, changes: number): Promise<void> {
    if (this.stopped) return;
    let sealed: Sealed<Uint8Array>;
    try {
      sealed = await this.cipher.encrypt(state);
    } catch (error) {
      // A lock took the key while encrypt() ran: there is nothing left to save
      if (this.stopped) return;
      throw error;
    }
    if (this.stopped) return;
    const db = await openLocalDb(this.userId);
    if (this.stopped) return;
    await this.put(db, sealed);
    this.savedChanges = Math.max(this.savedChanges, changes);
    await this.measure(state.byteLength);
  }

  private async put(db: LocalDb, copy: Sealed<Uint8Array>): Promise<void> {
    const sealed = copyToStore(copy);
    if (!this.unsent && !this.unsentOnDisk) {
      await db.put('encryptedDocs', sealed, this.storeKey);
      return;
    }
    const tx = db.transaction(['encryptedDocs', 'meta'], 'readwrite');
    const meta = tx.objectStore('meta');
    this.unsentOnDisk = this.unsent;
    await Promise.all([
      tx.objectStore('encryptedDocs').put(sealed, this.storeKey),
      this.unsent ? meta.put(true, this.unsentKey) : meta.delete(this.unsentKey),
      tx.done,
    ]);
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
    this.saveRest();
    try {
      await this.saving;
      await this.forgetting;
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
  target: LocalDocTarget,
  { record = true }: { record?: boolean } = {}
): Promise<LocalDocPersistence> {
  const { userId, orgId, pageId, lineage } = target;
  const lockName = docLockName(userId, orgId, pageId, lineage);
  const epoch = localWriteEpoch();
  const locks = webLocks();
  // Before anything is read or written: this waits while another tab deletes
  // the copy.
  const release = locks ? await holdDocLock(locks, lockName) : () => Promise.resolve();

  let persistence: LocalDocPersistence | null = null;
  try {
    // A wipe that ran during the wait did not see this copy: open nothing.
    if (!localWriteAllowed(epoch)) throw new Error(WIPED_WHILE_OPENING);
    await startPersistence(
      doc,
      target,
      epoch,
      release,
      (started) => {
        persistence = started;
        open.add(started);
      },
      record
    );
    // A probe that only reads a copy must not take over the record of the page
    if (record) {
      await recordPage(
        userId,
        {
          orgId,
          pageId,
          encrypted: !!target.cipher,
          bytes: docBytes(doc),
          lastOpenedAt: Date.now(),
          ...(lineage && { lineage }),
        },
        epoch
      );
    }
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
  { userId, orgId, pageId, cipher, lineage }: LocalDocTarget,
  epoch: number,
  release: ReleaseLock,
  register: (persistence: LocalDocPersistence) => void,
  record: boolean
): Promise<void> {
  const key = copyKey(orgId, pageId, lineage);
  const encrypted = !!cipher;
  const measure = (bytes: number) =>
    record
      ? recordPage(userId, { orgId, pageId, encrypted, bytes, ...(lineage && { lineage }) }, epoch)
      : Promise.resolve();

  if (cipher) {
    const encryptedCopy = new EncryptedDocPersistence(
      doc,
      userId,
      key,
      copyKey(orgId, pageId, lineage),
      cipher,
      epoch,
      measure,
      release
    );
    register(encryptedCopy);
    await encryptedCopy.load();
    return;
  }

  // Record the name first, so a wipe on a browser without
  // indexedDB.databases() can still find this database.
  const name = ydocDbName(userId, orgId, pageId, lineage);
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
  const { orgId, pageId, lineage } = record;
  if (isLocalCopyOpen(orgId, pageId, lineage)) return false;
  const locks = webLocks();
  if (!locks) return removeLocalDoc(userId, record, epoch);
  return locks.request(
    docLockName(userId, orgId, pageId, lineage),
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
  const { orgId, pageId, lineage } = record;
  const key = pageKey(orgId, pageId);
  // After a wipe there is nothing left to delete: do not reopen the database.
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return false;
  if (record.encrypted) {
    await db.delete('encryptedDocs', copyKey(orgId, pageId, lineage));
    await db.delete('meta', `${UNSENT_META_PREFIX}${copyKey(orgId, pageId, lineage)}`);
  } else {
    const name = ydocDbName(userId, orgId, pageId, lineage);
    await deleteDB(name);
    await db.delete('meta', `${YDOC_DB_META_PREFIX}${name}`);
  }
  // The base and the gap belong to this copy, and go with it
  if (lineage) await removeBaseAndGap(db, { orgId, pageId, lineage });
  // The record names one copy. A copy of an older history leaves the record of the live one
  const stored = await db.get('cachedPages', key);
  if (!stored || (stored.lineage ?? null) === (lineage ?? null)) {
    await db.delete('cachedPages', key);
  }
  return true;
}

/**
 * Stop every open persistence synchronously, then wait for their database
 * connections to close. Called by wipeLocalData() before it deletes.
 */
export async function stopAllLocalDocs(): Promise<void> {
  await Promise.all([...open].map((p) => p.stop()));
}

/** Whether this device holds a copy of the page under this history. Creates nothing. */
export async function hasLocalCopy(
  target: Omit<LocalDocTarget, 'cipher'> & { encrypted: boolean }
) {
  const { userId, orgId, pageId, lineage, encrypted } = target;
  const db = await openLocalDb(userId);
  if (encrypted) return !!(await db.get('encryptedDocs', copyKey(orgId, pageId, lineage)));
  const name = ydocDbName(userId, orgId, pageId, lineage);
  return !!(await db.get('meta', `${YDOC_DB_META_PREFIX}${name}`));
}

/**
 * Read a copy into a detached document, for a look. It records nothing and keeps nothing
 * open. The copy is never loaded into a live document: the caller destroys the document.
 * @returns null when the device holds no such copy
 */
export async function readLocalCopy(target: LocalDocTarget): Promise<Y.Doc | null> {
  if (!(await hasLocalCopy({ ...target, encrypted: !!target.cipher }))) return null;
  const doc = new Y.Doc();
  try {
    const persistence = await openLocalDoc(doc, target, { record: false });
    await persistence.stop();
  } catch (error) {
    doc.destroy();
    throw error;
  }
  return doc;
}

/**
 * Delete one copy of a page, and leave the record of another copy as it is. Leaves a
 * copy that is open.
 * @returns true when the copy was deleted
 */
export function removeLocalCopy(target: Omit<LocalDocTarget, 'cipher'> & { encrypted: boolean }) {
  const { userId, orgId, pageId, lineage, encrypted } = target;
  return deleteLocalDoc(userId, {
    orgId,
    pageId,
    encrypted,
    bytes: 0,
    lastOpenedAt: 0,
    kept: false,
    ...(lineage && { lineage }),
  });
}
