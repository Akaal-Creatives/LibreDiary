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
import { LOCAL_DB_PREFIX, openLocalDb } from './local-db';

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
  /** Write pending changes, then release the database. */
  destroy(): Promise<void>;
  /**
   * Stop at once (synchronously): cancel pending writes and write nothing
   * more. The promise resolves when the database connection is released.
   */
  stop(): Promise<void>;
}

const open = new Set<LocalDocPersistence>();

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
  constructor(private readonly idb: IndexeddbPersistence) {}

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

  destroy(): Promise<void> {
    return this.stop();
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
    private readonly key: string,
    private readonly cipher: DocCipher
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

  if (cipher) {
    const persistence = new EncryptedDocPersistence(doc, userId, `${orgId}/${pageId}`, cipher);
    open.add(persistence);
    try {
      await persistence.load();
    } catch (error) {
      await persistence.stop();
      throw error;
    }
    return persistence;
  }

  // Record the name first, so a wipe on a browser without
  // indexedDB.databases() can still find this database.
  const db = await openLocalDb(userId);
  await db.put('meta', true, `${YDOC_DB_META_PREFIX}${name}`);

  const idb = new IndexeddbPersistence(name, doc);
  const persistence = new PlainDocPersistence(idb);
  open.add(persistence);
  try {
    // whenSynced never settles when the database fails to open, so race it
    // against the open itself.
    await Promise.race([idb.whenSynced, idb._db.then(() => new Promise<never>(() => {}))]);
  } catch (error) {
    await persistence.stop();
    throw error;
  }
  return persistence;
}

/**
 * Stop every open persistence synchronously, then wait for their database
 * connections to close. Called by wipeLocalData() before it deletes.
 */
export async function stopAllLocalDocs(): Promise<void> {
  await Promise.all([...open].map((p) => p.stop()));
}
