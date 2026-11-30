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
 */

import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { deleteDB } from 'idb';
import {
  LOCAL_DB_PREFIX,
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
  /** Write pending changes, then release the database. */
  destroy(): Promise<void>;
  /**
   * Stop at once (synchronously): cancel pending writes and write nothing
   * more. The promise resolves when the database connection is released.
   */
  stop(): Promise<void>;
}

const open = new Set<LocalDocPersistence>();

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

class PlainDocPersistence implements LocalDocPersistence {
  constructor(
    readonly key: string,
    private readonly idb: IndexeddbPersistence,
    private readonly measure: (bytes: number) => Promise<void>
  ) {}

  private closed: Promise<void> | null = null;

  stop(): Promise<void> {
    if (!this.closed) {
      open.delete(this);
      // y-indexeddb writes each update as it happens; close() lets the
      // pending writes finish.
      this.closed = this.idb.destroy().catch(() => undefined);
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
    private readonly measure: (bytes: number) => Promise<void>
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
    return Promise.resolve();
  }

  async destroy(): Promise<void> {
    if (this.stopped) return;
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
  const { userId, orgId, pageId, cipher } = target;
  const name = ydocDbName(userId, orgId, pageId);
  const key = pageKey(orgId, pageId);
  const epoch = localWriteEpoch();
  const encrypted = !!cipher;
  const measure = (bytes: number) => recordPage(userId, { orgId, pageId, encrypted, bytes }, epoch);

  let persistence: EncryptedDocPersistence | PlainDocPersistence;
  if (cipher) {
    const encryptedCopy = new EncryptedDocPersistence(doc, userId, key, cipher, measure);
    persistence = encryptedCopy;
    open.add(persistence);
    try {
      await encryptedCopy.load();
    } catch (error) {
      await persistence.stop();
      throw error;
    }
  } else {
    // Record the name first, so a wipe on a browser without
    // indexedDB.databases() can still find this database.
    const db = await openLocalDbForWrite(userId, epoch);
    if (!db) throw new Error('Local data was wiped while the page opened');
    await db.put('meta', true, `${YDOC_DB_META_PREFIX}${name}`);

    const idb = new IndexeddbPersistence(name, doc);
    persistence = new PlainDocPersistence(key, idb, measure);
    open.add(persistence);
    try {
      // whenSynced never settles when the database fails to open, so race it
      // against the open itself.
      await Promise.race([idb.whenSynced, idb._db.then(() => new Promise<never>(() => {}))]);
    } catch (error) {
      await persistence.stop();
      throw error;
    }
  }

  await recordPage(
    userId,
    { orgId, pageId, encrypted, bytes: docBytes(doc), lastOpenedAt: Date.now() },
    epoch
  );
  return persistence;
}

/**
 * Delete the local copy of a page and its cache record. Refuses a page that
 * is open: y-indexeddb closes itself when its database is deleted, so the
 * open editor would stop saving.
 */
export async function deleteLocalDoc(
  userId: string,
  record: CachedPageRecord,
  epoch: number = localWriteEpoch()
): Promise<void> {
  const { orgId, pageId } = record;
  if (isLocalDocOpen(orgId, pageId)) {
    throw new Error(`The local copy of page ${pageId} is open`);
  }
  const key = pageKey(orgId, pageId);
  // After a wipe there is nothing left to delete: do not reopen the database.
  const db = await openLocalDbForWrite(userId, epoch);
  if (!db) return;
  if (record.encrypted) {
    await db.delete('encryptedDocs', key);
  } else {
    const name = ydocDbName(userId, orgId, pageId);
    await deleteDB(name);
    await db.delete('meta', `${YDOC_DB_META_PREFIX}${name}`);
  }
  await db.delete('cachedPages', key);
}

/**
 * Stop every open persistence synchronously, then wait for their database
 * connections to close. Called by wipeLocalData() before it deletes.
 */
export async function stopAllLocalDocs(): Promise<void> {
  await Promise.all([...open].map((p) => p.stop()));
}
