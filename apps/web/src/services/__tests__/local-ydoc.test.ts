import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { generateKey } from '@librediary/shared/crypto';
import { useEncryption } from '@/composables/useEncryption';
import {
  ENCRYPTED_SAVE_DELAY_MS,
  openLocalDoc,
  ydocDbName,
  type DocCipher,
  type LocalDocTarget,
} from '../local-ydoc';
import { closeLocalDb, localDbName, openLocalDb } from '../local-db';
import { wipeLocalData } from '../local-wipe';
import { createCacheStorage } from '@/test/cache-storage';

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
    encrypt: (data) => encryptBinary(data, key),
    decrypt: (data) => decryptBinary(data, key),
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
});
