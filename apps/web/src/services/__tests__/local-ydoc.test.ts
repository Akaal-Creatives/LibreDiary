import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { generateKey } from '@librediary/shared/crypto';
import { useEncryption } from '@/composables/useEncryption';
import {
  ENCRYPTED_SAVE_DELAY_MS,
  deleteLocalDoc,
  docLockName,
  isLocalDocOpen,
  openLocalDoc,
  removeLocalCopy,
  stopAllLocalDocs,
  ydocDbName,
  type DocCipher,
  type LocalDocTarget,
} from '../local-ydoc';
import type { Sealed } from '../workspace-key';
import { closeLocalDb, localDbName, openLocalDb, type CachedPageRecord } from '../local-db';
import { wipeLocalData } from '../local-wipe';
import type * as LocalYdoc from '../local-ydoc';
import type * as LocalDb from '../local-db';
import { createCacheStorage } from '@/test/cache-storage';
import { createWebLocks, type FakeLocks } from '@/test/web-locks';

const plain = (userId = 'user-1'): LocalDocTarget => ({
  userId,
  orgId: 'org-1',
  pageId: 'page-1',
  cipher: null,
});

function text(doc: Y.Doc): string {
  return doc.getText('t').toString();
}

async function cipherFor(key: Uint8Array): Promise<DocCipher> {
  const { encryptBinary, decryptBinary } = useEncryption();
  return {
    encrypt: (data) => encryptBinary(data, { key, keyEpoch: 1 }),
    decrypt: ({ sealed }) => decryptBinary(sealed, key),
  };
}

/** Let the debounced encrypted save run and finish. */
async function flushEncryptedSave(): Promise<void> {
  await vi.advanceTimersByTimeAsync(ENCRYPTED_SAVE_DELAY_MS + 10);
  vi.useRealTimers();
  // The save encrypts (libsodium) and writes after the timer: let it finish
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Open a fresh doc with the stored local state, then release it. */
async function reload(target: LocalDocTarget): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const persistence = await openLocalDoc(doc, target);
  await persistence.destroy();
  return doc;
}

describe('local-ydoc', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('caches', createCacheStorage());
  });

  afterEach(async () => {
    vi.useRealTimers();
    await closeLocalDb();
    vi.unstubAllGlobals();
  });

  describe('ydocDbName', () => {
    it('names the page database with the wipe prefix', () => {
      expect(ydocDbName('user-1', 'org-1', 'page-1')).toBe('librediary:ydoc:user-1:org-1/page-1');
    });

    it.each([
      ['', 'org-1', 'page-1'],
      ['user-1', 'org/1', 'page-1'],
      ['user-1', 'org-1', 'page:1'],
      ['user 1', 'org-1', 'page-1'],
    ])('refuses an unsafe id part (%s, %s, %s)', (u, o, p) => {
      expect(() => ydocDbName(u, o, p)).toThrow(/Invalid/);
    });
  });

  describe('plain workspace (y-indexeddb)', () => {
    it('keeps offline edits after a reload', async () => {
      const doc = new Y.Doc();
      const persistence = await openLocalDoc(doc, plain());
      doc.getText('t').insert(0, 'written offline');
      await persistence.destroy();
      doc.destroy();

      expect(text(await reload(plain()))).toBe('written offline');
    });

    it('merges edits made on two clients while both were offline', async () => {
      // Both clients start from the same server state
      const server = new Y.Doc();
      server.getText('t').insert(0, 'base');
      const base = Y.encodeStateAsUpdate(server);

      const clients = ['user-a', 'user-b'];
      for (const userId of clients) {
        const doc = new Y.Doc();
        const p = await openLocalDoc(doc, plain(userId));
        Y.applyUpdate(doc, base);
        await p.destroy();
      }

      // Offline: each client edits its local copy, then the app reloads
      const a = new Y.Doc();
      const pa = await openLocalDoc(a, plain('user-a'));
      a.getText('t').insert(0, 'A ');
      await pa.destroy();
      const b = new Y.Doc();
      const pb = await openLocalDoc(b, plain('user-b'));
      b.getText('t').insert(4, ' B');
      await pb.destroy();

      // Reconnect: each reloaded copy syncs with the server
      const ra = await reload(plain('user-a'));
      const rb = await reload(plain('user-b'));
      for (const client of [ra, rb]) {
        Y.applyUpdate(server, Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)));
      }
      for (const client of [ra, rb]) {
        Y.applyUpdate(client, Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)));
      }

      expect(text(server)).toBe('A base B');
      expect(text(ra)).toBe('A base B');
      expect(text(rb)).toBe('A base B');
    });

    it('records the page database name for the wipe fallback', async () => {
      const p = await openLocalDoc(new Y.Doc(), plain());
      await p.destroy();
      const db = await openLocalDb('user-1');
      expect(await db.get('meta', `ydoc-db:${ydocDbName('user-1', 'org-1', 'page-1')}`)).toBe(true);
    });
  });

  describe('encrypted workspace (D1)', () => {
    let key: Uint8Array;
    let cipher: DocCipher;
    const target = (): LocalDocTarget => ({ ...plain(), cipher });

    beforeEach(async () => {
      key = await generateKey();
      cipher = await cipherFor(key);
    });

    it('stores only ciphertext and restores the edits with the key', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const doc = new Y.Doc();
      const persistence = await openLocalDoc(doc, target());
      doc.getText('t').insert(0, 'secret diary entry');
      await flushEncryptedSave();
      await persistence.destroy();

      const db = await openLocalDb('user-1');
      const stored = await db.get('encryptedDocs', 'org-1/page-1');
      expect(stored).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(stored)).not.toContain('secret');
      // No y-indexeddb database holds a plaintext copy
      const names = (await indexedDB.databases()).map((d) => d.name);
      expect(names).toEqual([localDbName('user-1')]);

      expect(text(await reload(target()))).toBe('secret diary entry');
    });

    it('saves pending changes when the page closes before the save delay', async () => {
      const doc = new Y.Doc();
      const persistence = await openLocalDoc(doc, target());
      doc.getText('t').insert(0, 'quick edit');
      await persistence.destroy();
      doc.destroy();

      expect(text(await reload(target()))).toBe('quick edit');
    });

    it('cannot read the stored state with another key', async () => {
      const doc = new Y.Doc();
      const persistence = await openLocalDoc(doc, target());
      doc.getText('t').insert(0, 'secret');
      await persistence.destroy();

      const wrong = await cipherFor(await generateKey());
      await expect(openLocalDoc(new Y.Doc(), { ...plain(), cipher: wrong })).rejects.toThrow();
    });

    it('writes nothing after stop(), as on lock', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const doc = new Y.Doc();
      const persistence = await openLocalDoc(doc, target());
      doc.getText('t').insert(0, 'typed just before lock');
      await persistence.stop();
      key.fill(0);
      await flushEncryptedSave();

      const db = await openLocalDb('user-1');
      expect(await db.get('encryptedDocs', 'org-1/page-1')).toBeUndefined();
    });

    it.each([
      ['a lock stops the copy during a save: the close does not fail', true],
      ['a save fails for another reason: the close reports it', false],
    ])('when %s', async (_name, locked) => {
      const doc = new Y.Doc();
      let started!: () => void;
      const encrypting = new Promise<void>((resolve) => (started = resolve));
      let refuse!: (error: Error) => void;
      const cipher = {
        ...(await cipherFor(key)),
        encrypt: () => {
          started();
          return new Promise<Sealed<Uint8Array>>((_resolve, reject) => (refuse = reject));
        },
      };
      const persistence = await openLocalDoc(doc, { ...plain(), cipher });
      doc.getText('t').insert(0, 'typed just before lock');
      const closing = persistence.destroy();
      await encrypting;
      if (locked) void persistence.stop();
      refuse(new Error('The encryption keys were cleared'));
      if (locked) await expect(closing).resolves.toBeUndefined();
      else await expect(closing).rejects.toThrow('cleared');
    });
  });

  describe('what is not in an encrypted copy yet', () => {
    let key: Uint8Array;
    beforeEach(async () => {
      key = await generateKey();
    });
    const stored = async (cipher: DocCipher) => {
      const sealed = await (await openLocalDb('user-1')).get('encryptedDocs', 'org-1/page-1');
      if (!sealed) return null;
      const doc = new Y.Doc();
      // The first key: the bytes alone
      if (!(sealed instanceof Uint8Array)) throw new Error('A number on a copy of the first key');
      Y.applyUpdate(doc, await cipher.decrypt({ sealed, keyEpoch: 1 }));
      return doc.getText('t').toString();
    };

    it('is known from the change until it is written, and can be written at once', async () => {
      const cipher = await cipherFor(key);
      const doc = new Y.Doc();
      const copy = await openLocalDoc(doc, { ...plain(), cipher });
      expect(copy.hasUnsaved).toBe(false);
      doc.getText('t').insert(0, 'one');
      expect(copy.hasUnsaved).toBe(true);
      const saving = copy.save();
      doc.getText('t').insert(0, 'two ');
      await saving;
      expect(await stored(cipher)).toBe('one');
      // The second change came after the state was taken
      expect(copy.hasUnsaved).toBe(true);
      await copy.save();
      expect(await stored(cipher)).toBe('two one');
      expect(copy.hasUnsaved).toBe(false);
      await copy.destroy();
    });

    it('stays unsaved when a save fails, and the next save has it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const good = await cipherFor(key);
      let fails = true;
      const cipher = {
        ...good,
        encrypt: async (data: Uint8Array) => {
          if (fails) throw new Error('no answer');
          return good.encrypt(data);
        },
      };
      const doc = new Y.Doc();
      const copy = await openLocalDoc(doc, { ...plain(), cipher });
      doc.getText('t').insert(0, 'one');
      await expect(copy.save()).rejects.toThrow('no answer');
      expect(copy.hasUnsaved).toBe(true);
      fails = false;
      await copy.destroy();
      expect(await stored(good)).toBe('one');
    });

    it('keeps the mark of an unsent edit with the copy, and removes both together', async () => {
      const cipher = await cipherFor(key);
      const target = { ...plain(), cipher };
      const unsentNow = async () => {
        const copy = await openLocalDoc(new Y.Doc(), target);
        await copy.stop();
        return copy.unsent;
      };
      const doc = new Y.Doc();
      const first = await openLocalDoc(doc, target);
      doc.getText('t').insert(0, 'one');
      first.setUnsent(true);
      await first.destroy();
      expect(await unsentNow()).toBe(true);

      const second = await openLocalDoc(new Y.Doc(), target);
      second.setUnsent(false);
      await second.destroy();
      expect(await unsentNow()).toBe(false);

      const third = await openLocalDoc(doc, target);
      doc.getText('t').insert(0, 'more ');
      third.setUnsent(true);
      await third.destroy();
      await removeLocalCopy({ ...target, encrypted: true });
      expect(await (await openLocalDb('user-1')).getAllKeys('meta')).toEqual([]);
    });
  });

  describe('wipe', () => {
    it('deletes page databases that are still open', async () => {
      const doc = new Y.Doc();
      await openLocalDoc(doc, plain());
      doc.getText('t').insert(0, 'x');

      await wipeLocalData('user-1');

      expect(await indexedDB.databases()).toEqual([]);
    });

    it('leaves nothing behind when an encrypted save is pending at wipe time', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const key = await generateKey();
      const doc = new Y.Doc();
      await openLocalDoc(doc, { ...plain(), cipher: await cipherFor(key) });
      doc.getText('t').insert(0, 'typed just before lock');

      await wipeLocalData('user-1');
      await flushEncryptedSave();

      expect(await indexedDB.databases()).toEqual([]);
    });

    it('finds page databases through the meta store without indexedDB.databases()', async () => {
      const doc = new Y.Doc();
      const p = await openLocalDoc(doc, plain());
      doc.getText('t').insert(0, 'x');
      await p.destroy();
      const factory = indexedDB;
      const listed = await factory.databases();
      expect(listed.map((d) => d.name).sort()).toEqual([
        localDbName('user-1'),
        ydocDbName('user-1', 'org-1', 'page-1'),
      ]);

      // A browser with no indexedDB.databases()
      vi.stubGlobal('indexedDB', {
        open: (name: string, version?: number) => factory.open(name, version),
        deleteDatabase: (name: string) => factory.deleteDatabase(name),
        cmp: (a: unknown, b: unknown) => factory.cmp(a, b),
      });
      await wipeLocalData('user-1');

      expect(await factory.databases()).toEqual([]);
    });
  });

  describe('wipe while a plain page opens', () => {
    const LOCK = docLockName('user-1', 'org-1', 'page-1');
    let fake: FakeLocks;

    beforeEach(() => {
      fake = createWebLocks();
      vi.stubGlobal('navigator', { locks: fake.locks });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await stopAllLocalDocs();
    });

    async function expectNothingLeft(opening: Promise<unknown>): Promise<void> {
      await expect(opening).rejects.toThrow(/wiped/);
      const names = (await indexedDB.databases()).map((d) => d.name);
      expect(names).not.toContain(ydocDbName('user-1', 'org-1', 'page-1'));
      expect(fake.held(LOCK)).toEqual([]);
      expect(isLocalDocOpen('org-1', 'page-1')).toBe(false);
    }

    it('creates no page database when the wipe runs during the name write', async () => {
      const db = await openLocalDb('user-1');
      const put = db.put.bind(db);
      vi.spyOn(db, 'put').mockImplementationOnce(async (...args) => {
        const key = await put(...args);
        await wipeLocalData('user-1');
        return key;
      });

      await expectNothingLeft(openLocalDoc(new Y.Doc(), plain()));
    });

    it('removes the page database when the wipe runs while it opens', async () => {
      const opening = openLocalDoc(new Y.Doc(), plain());
      opening.catch(() => undefined);
      // The persistence is registered; its database is still opening
      while (!isLocalDocOpen('org-1', 'page-1')) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      await wipeLocalData('user-1');

      await expectNothingLeft(opening);
    });

    it('deletes by name a database that the wipe did not list', async () => {
      // The wipe reads the names before the new database appears
      vi.spyOn(indexedDB, 'databases').mockResolvedValue([]);
      const opening = openLocalDoc(new Y.Doc(), plain());
      opening.catch(() => undefined);
      while (!isLocalDocOpen('org-1', 'page-1')) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      await wipeLocalData('user-1');
      await expect(opening).rejects.toThrow(/wiped/);
      vi.restoreAllMocks();

      await expectNothingLeft(opening);
    });
  });

  describe('another tab (Web Locks)', () => {
    const LOCK = docLockName('user-1', 'org-1', 'page-1');
    let fake: FakeLocks;
    let tabB: typeof LocalYdoc;
    let tabBDb: typeof LocalDb;

    beforeEach(async () => {
      fake = createWebLocks();
      vi.stubGlobal('navigator', { locks: fake.locks });
      // A second module registry: its own set of open documents
      vi.resetModules();
      tabB = await import('../local-ydoc');
      tabBDb = await import('../local-db');
    });

    afterEach(async () => {
      await tabBDb.closeLocalDb();
    });

    async function record(): Promise<CachedPageRecord | undefined> {
      return (await openLocalDb('user-1')).get('cachedPages', 'org-1/page-1');
    }

    async function cached(target: LocalDocTarget = plain()): Promise<CachedPageRecord> {
      const doc = new Y.Doc();
      const persistence = await openLocalDoc(doc, target);
      doc.getText('t').insert(0, 'old text');
      await persistence.destroy();
      return (await record())!;
    }

    const names = async () => (await indexedDB.databases()).map((d) => d.name);

    it('names the lock after the user and the page', () => {
      expect(LOCK).toBe('librediary:doc-open:user-1:org-1/page-1');
      expect(() => docLockName('user-1', 'org/1', 'page-1')).toThrow(/Invalid/);
    });

    it('does not delete a page that another tab has open', async () => {
      const copy = await cached();
      const persistence = await openLocalDoc(new Y.Doc(), plain());

      await expect(tabB.deleteLocalDoc('user-1', copy)).resolves.toBe(false);

      expect(await names()).toContain(ydocDbName('user-1', 'org-1', 'page-1'));
      expect(await record()).toBeDefined();
      await persistence.destroy();
      await expect(tabB.deleteLocalDoc('user-1', copy)).resolves.toBe(true);
      expect(await names()).not.toContain(ydocDbName('user-1', 'org-1', 'page-1'));
      expect(await record()).toBeUndefined();
    });

    it.each(['plain', 'encrypted'])(
      'deletes a copy at once after this tab closed it (%s)',
      async (kind) => {
        const cipher = kind === 'encrypted' ? await cipherFor(await generateKey()) : null;
        const persistence = await openLocalDoc(new Y.Doc(), { ...plain(), cipher });
        expect(fake.held(LOCK)).toEqual(['shared']);
        const copy = (await record())!;

        await persistence.destroy();

        await expect(deleteLocalDoc('user-1', copy)).resolves.toBe(true);
      }
    );

    it.each(['plain', 'encrypted'])(
      'releases the lock before stop() and a second destroy() resolve (%s)',
      async (kind) => {
        const cipher = kind === 'encrypted' ? await cipherFor(await generateKey()) : null;
        const persistence = await openLocalDoc(new Y.Doc(), { ...plain(), cipher });

        const stopped = persistence.stop();
        await persistence.destroy();
        expect(fake.held(LOCK)).toEqual([]);
        await stopped;
      }
    );

    it('makes a tab that opens a page during its deletion wait, then gives an empty copy', async () => {
      const copy = await cached();
      const deleted = tabB.deleteLocalDoc('user-1', copy);
      const doc = new Y.Doc();
      const opening = openLocalDoc(doc, plain());

      await expect(deleted).resolves.toBe(true);
      const persistence = await opening;
      expect(text(doc)).toBe('');
      doc.getText('t').insert(0, 'new text');
      await persistence.destroy();

      expect(text(await reload(plain()))).toBe('new text');
      expect(await record()).toBeDefined();
      const db = await openLocalDb('user-1');
      expect(await db.get('meta', `ydoc-db:${ydocDbName('user-1', 'org-1', 'page-1')}`)).toBe(true);
    });

    it('does not open a copy when a wipe ran while it waited for the lock', async () => {
      const cipher = await cipherFor(await generateKey());
      let release!: () => void;
      const other = fake.locks.request(
        LOCK,
        { mode: 'exclusive' },
        () => new Promise<void>((resolve) => (release = resolve))
      );
      const opening = openLocalDoc(new Y.Doc(), { ...plain(), cipher });
      const refused = expect(opening).rejects.toThrow(/wiped/);
      await wipeLocalData('user-1');
      release();

      await refused;
      await other;
      expect(fake.held(LOCK)).toEqual([]);
      expect(await names()).toEqual([]);
    });

    it('releases the lock when the encrypted load fails', async () => {
      await cached({ ...plain(), cipher: await cipherFor(await generateKey()) });
      const wrong = await cipherFor(await generateKey());

      await expect(openLocalDoc(new Y.Doc(), { ...plain(), cipher: wrong })).rejects.toThrow();

      expect(fake.held(LOCK)).toEqual([]);
    });

    it.each(['meta', 'cachedPages'])(
      'releases the lock when the %s write fails during the open',
      async (store) => {
        const db = await openLocalDb('user-1');
        if (store === 'meta') {
          vi.spyOn(db, 'put').mockRejectedValueOnce(new Error('quota'));
        } else {
          vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
            throw new Error('quota');
          });
        }

        await expect(openLocalDoc(new Y.Doc(), plain())).rejects.toThrow('quota');

        expect(fake.held(LOCK)).toEqual([]);
        expect(isLocalDocOpen('org-1', 'page-1')).toBe(false);
        vi.restoreAllMocks();
      }
    );

    it('wipes every database while pages are open in two tabs', async () => {
      await openLocalDoc(new Y.Doc(), plain());
      await tabB.openLocalDoc(new Y.Doc(), { ...plain(), pageId: 'page-2' });
      await tabBDb.closeLocalDb();
      expect(fake.held(LOCK)).toEqual(['shared']);

      await wipeLocalData('user-1');

      expect(await names()).toEqual([]);
      expect(fake.held(LOCK)).toEqual([]);
    });
  });

  describe('without Web Locks', () => {
    it('refuses to delete a page open in this tab and deletes it after the close', async () => {
      vi.stubGlobal('navigator', {});
      const persistence = await openLocalDoc(new Y.Doc(), plain());
      const copy = (await (await openLocalDb('user-1')).get('cachedPages', 'org-1/page-1'))!;

      await expect(deleteLocalDoc('user-1', copy)).resolves.toBe(false);
      await persistence.destroy();
      await expect(deleteLocalDoc('user-1', copy)).resolves.toBe(true);
    });
  });
});
