import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import type { PageWithChildren } from '@librediary/shared';
import { generateKey } from '@librediary/shared/crypto';
import { useEncryption } from '@/composables/useEncryption';
import { openLocalDoc, ydocDbName, type DocCipher } from '../local-ydoc';
import { closeLocalDb, localWriteEpoch, openLocalDb } from '../local-db';
import { wipeLocalData } from '../local-wipe';
import {
  DEFAULT_OFFLINE_SETTINGS,
  OFFLINE_SETTINGS_STORAGE_KEY,
  OfflineCacheFullError,
  enforceCacheLimit,
  listCachedPages,
  loadOfflineSettings,
  loadTreeSnapshot,
  openCachedDoc,
  saveTreeSnapshot,
  setCacheLimit,
  setPageKept,
  totalBytes,
} from '../offline-cache';
import type * as LocalDb from '../local-db';
import { createCacheStorage } from '@/test/cache-storage';
import { createWebLocks } from '@/test/web-locks';

const USER = 'user-1';
const ORG = 'org-1';

async function dbNames(): Promise<string[]> {
  return (await indexedDB.databases()).map((d) => d.name ?? '').sort();
}

function setLimit(bytes: number): void {
  localStorage.setItem(
    OFFLINE_SETTINGS_STORAGE_KEY,
    JSON.stringify({ cacheLimitBytes: bytes, autoSync: true })
  );
}

/** Open a page at time `openedAt`, write `chars` characters into it, close it. */
async function cachePage(
  pageId: string,
  openedAt: number,
  chars = 1000,
  cipher: DocCipher | null = null
): Promise<void> {
  const now = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
  const doc = new Y.Doc();
  const persistence = await openLocalDoc(doc, { userId: USER, orgId: ORG, pageId, cipher });
  doc.getText('t').insert(0, 'x'.repeat(chars));
  await persistence.destroy();
  doc.destroy();
  now.mockRestore();
}

async function cachedIds(): Promise<string[]> {
  return (await listCachedPages(USER)).map((r) => r.pageId).sort();
}

describe('offline-cache', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('caches', createCacheStorage());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeLocalDb();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  describe('settings', () => {
    it('uses the defaults when nothing or a damaged value is stored', () => {
      expect(loadOfflineSettings()).toEqual(DEFAULT_OFFLINE_SETTINGS);
      localStorage.setItem(OFFLINE_SETTINGS_STORAGE_KEY, '{not json');
      expect(loadOfflineSettings()).toEqual(DEFAULT_OFFLINE_SETTINGS);
      localStorage.setItem(OFFLINE_SETTINGS_STORAGE_KEY, '{"cacheLimitBytes":-5,"autoSync":"x"}');
      expect(loadOfflineSettings()).toEqual(DEFAULT_OFFLINE_SETTINGS);
    });

    it('refuses an invalid limit', async () => {
      await expect(setCacheLimit(USER, 0)).rejects.toThrow(/Invalid/);
      await expect(setCacheLimit(USER, 1.5)).rejects.toThrow(/Invalid/);
    });
  });

  describe('eviction', () => {
    it('records each opened page with its size and open time', async () => {
      await cachePage('page-a', 1000, 500);
      const [record] = await listCachedPages(USER);
      expect(record).toMatchObject({
        orgId: ORG,
        pageId: 'page-a',
        lastOpenedAt: 1000,
        kept: false,
      });
      expect(record!.bytes).toBeGreaterThan(500);
    });

    it('deletes the least recently opened pages first, down to the limit', async () => {
      await cachePage('page-old', 1000);
      await cachePage('page-mid', 2000);
      await cachePage('page-new', 3000);
      const sizes = await listCachedPages(USER);
      // Room for two pages only
      setLimit(totalBytes(sizes) - 1);

      const evicted = await enforceCacheLimit(USER);

      expect(evicted.map((r) => r.pageId)).toEqual(['page-old']);
      expect(await cachedIds()).toEqual(['page-mid', 'page-new']);
      // The real data is gone, with its wipe record
      expect(await dbNames()).not.toContain(ydocDbName(USER, ORG, 'page-old'));
      expect(await dbNames()).toContain(ydocDbName(USER, ORG, 'page-mid'));
      const meta = await (await openLocalDb(USER)).getAllKeys('meta');
      expect(meta.some((k) => k.includes('page-old'))).toBe(false);
    });

    it('keeps the total under the limit as pages are opened, edited and closed', async () => {
      await cachePage('page-1', 1000);
      const limit = totalBytes(await listCachedPages(USER)) * 2 + 10;
      setLimit(limit);

      // The app's order: open (size still 2 bytes), edit, close
      for (let i = 2; i <= 6; i++) {
        vi.spyOn(Date, 'now').mockReturnValue(i * 1000);
        const doc = new Y.Doc();
        const copy = await openCachedDoc(doc, {
          userId: USER,
          orgId: ORG,
          pageId: `page-${i}`,
          cipher: null,
        });
        vi.restoreAllMocks();
        doc.getText('t').insert(0, 'x'.repeat(1000));
        await copy.destroy();
        doc.destroy();
        expect(totalBytes(await listCachedPages(USER))).toBeLessThanOrEqual(limit);
      }
      expect(await cachedIds()).toEqual(['page-5', 'page-6']);
    });

    it('never deletes a kept page, even the oldest', async () => {
      await cachePage('page-kept', 1000);
      await cachePage('page-2', 2000);
      await cachePage('page-3', 3000);
      await setPageKept(USER, ORG, 'page-kept', true);
      setLimit(totalBytes(await listCachedPages(USER)) - 1);

      await enforceCacheLimit(USER);

      expect(await cachedIds()).toEqual(['page-3', 'page-kept']);
      expect(await dbNames()).toContain(ydocDbName(USER, ORG, 'page-kept'));
    });

    it('deletes every other page, and no kept page, when the kept pages are over the limit', async () => {
      await cachePage('page-kept-a', 1000);
      await cachePage('page-2', 2000);
      await cachePage('page-kept-b', 3000);
      await cachePage('page-4', 4000);
      await setPageKept(USER, ORG, 'page-kept-a', true);
      await setPageKept(USER, ORG, 'page-kept-b', true);
      setLimit(1);

      const evicted = await enforceCacheLimit(USER);

      expect(evicted.map((r) => r.pageId)).toEqual(['page-2', 'page-4']);
      expect(await cachedIds()).toEqual(['page-kept-a', 'page-kept-b']);
      expect(await dbNames()).toContain(ydocDbName(USER, ORG, 'page-kept-a'));
      expect(await dbNames()).toContain(ydocDbName(USER, ORG, 'page-kept-b'));
    });

    it('never deletes a page that is open', async () => {
      await cachePage('page-open', 1000);
      await cachePage('page-2', 2000);
      const doc = new Y.Doc();
      const open = await openLocalDoc(doc, {
        userId: USER,
        orgId: ORG,
        pageId: 'page-open',
        cipher: null,
      });
      setLimit(1);

      await enforceCacheLimit(USER);

      expect(await cachedIds()).toEqual(['page-open']);
      await open.destroy();
    });

    it('deletes an encrypted copy from the encrypted store', async () => {
      const { encryptBinary, decryptBinary } = useEncryption();
      const key = await generateKey();
      const cipher: DocCipher = {
        encrypt: (d) => encryptBinary(d, { key, keyEpoch: 1 }),
        decrypt: ({ sealed }) => decryptBinary(sealed, key),
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await cachePage('page-enc', 1000, 1000, cipher);
      vi.useRealTimers();
      await cachePage('page-2', 2000);
      const db = await openLocalDb(USER);
      expect(await db.get('encryptedDocs', `${ORG}/page-enc`)).toBeDefined();
      setLimit(totalBytes(await listCachedPages(USER)) - 1);

      await enforceCacheLimit(USER);

      expect(await db.get('encryptedDocs', `${ORG}/page-enc`)).toBeUndefined();
      expect(await cachedIds()).toEqual(['page-2']);
    });
  });

  describe('eviction with a page open in another tab (Web Locks)', () => {
    let tabBDb: typeof LocalDb | null = null;

    afterEach(async () => {
      await tabBDb?.closeLocalDb();
    });

    it('skips that page, evicts the next one, and evicts it once it is closed', async () => {
      vi.stubGlobal('navigator', { locks: createWebLocks().locks });
      await cachePage('page-old', 1000);
      await cachePage('page-mid', 2000);
      await cachePage('page-new', 3000);
      vi.resetModules();
      const tabB = await import('../local-ydoc');
      tabBDb = await import('../local-db');
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      const open = await tabB.openLocalDoc(new Y.Doc(), {
        userId: USER,
        orgId: ORG,
        pageId: 'page-old',
        cipher: null,
      });
      now.mockRestore();
      // Room for two pages only
      setLimit(totalBytes(await listCachedPages(USER)) - 1);

      const evicted = await enforceCacheLimit(USER);

      // The skipped bytes still count, so the next candidate goes
      expect(evicted.map((r) => r.pageId)).toEqual(['page-mid']);
      expect(await cachedIds()).toEqual(['page-new', 'page-old']);
      expect(await dbNames()).toContain(ydocDbName(USER, ORG, 'page-old'));

      await open.destroy();
      setLimit(totalBytes(await listCachedPages(USER)) - 1);

      expect((await enforceCacheLimit(USER)).map((r) => r.pageId)).toEqual(['page-old']);
      expect(await dbNames()).not.toContain(ydocDbName(USER, ORG, 'page-old'));
    });
  });

  describe('keep offline', () => {
    it('refuses to keep a page with no local copy', async () => {
      await expect(setPageKept(USER, ORG, 'nope', true)).rejects.toThrow(/no local copy/);
    });

    it('refuses to keep a page when the kept pages would go over the limit', async () => {
      await cachePage('page-a', 1000);
      await cachePage('page-b', 2000);
      const [a] = await listCachedPages(USER);
      setLimit(a!.bytes + 10);
      await setPageKept(USER, ORG, 'page-a', true);

      await expect(setPageKept(USER, ORG, 'page-b', true)).rejects.toBeInstanceOf(
        OfflineCacheFullError
      );
      expect((await listCachedPages(USER)).find((r) => r.pageId === 'page-b')?.kept).toBe(false);
    });

    it('refuses a limit below the size of the kept pages', async () => {
      await cachePage('page-a', 1000);
      await setPageKept(USER, ORG, 'page-a', true);

      await expect(setCacheLimit(USER, 10)).rejects.toBeInstanceOf(OfflineCacheFullError);
      expect(loadOfflineSettings().cacheLimitBytes).toBe(DEFAULT_OFFLINE_SETTINGS.cacheLimitBytes);
    });

    it('a lower limit evicts the pages that are not kept', async () => {
      await cachePage('page-a', 1000);
      await cachePage('page-b', 2000);
      await setPageKept(USER, ORG, 'page-b', true);
      const b = (await listCachedPages(USER)).find((r) => r.pageId === 'page-b')!;

      await setCacheLimit(USER, b.bytes);

      expect(await cachedIds()).toEqual(['page-b']);
    });

    it('a page no longer kept can be evicted again', async () => {
      await cachePage('page-a', 1000);
      await cachePage('page-b', 2000);
      await setPageKept(USER, ORG, 'page-a', true);
      // Room for page-a only. A limit near the size of two pages is not stable: the
      // random Yjs client id makes the size of a copy differ by a few bytes.
      const a = (await listCachedPages(USER)).find((r) => r.pageId === 'page-a')!;
      setLimit(totalBytes([a]));
      await enforceCacheLimit(USER);
      expect(await cachedIds()).toEqual(['page-a']);

      // Shorter than page-a, so that it fits whatever client ids the two copies get
      await cachePage('page-c', 3000, 900);
      await setPageKept(USER, ORG, 'page-a', false);

      expect(await cachedIds()).toEqual(['page-c']);
    });

    it('a write started before the wipe does not recreate the database', async () => {
      await cachePage('page-a', 1000);
      const epoch = localWriteEpoch();
      await wipeLocalData(USER);

      await setPageKept(USER, ORG, 'page-a', true, epoch);
      await enforceCacheLimit(USER, epoch);

      expect(await dbNames()).toEqual([]);
    });
  });

  describe('workspace snapshots', () => {
    const tree: PageWithChildren[] = [
      {
        id: 'p1',
        title: 'Parent',
        htmlContent: '<p>secret body</p>',
        children: [
          {
            id: 'p2',
            title: 'Child',
            htmlContent: '<p>child body</p>',
            children: [],
          } as unknown as PageWithChildren,
        ],
      } as unknown as PageWithChildren,
    ];

    it('saves and loads the tree without any page body', async () => {
      await saveTreeSnapshot(USER, ORG, tree);

      const loaded = await loadTreeSnapshot(USER, ORG);
      expect(loaded?.[0]?.title).toBe('Parent');
      expect(loaded?.[0]?.children[0]?.title).toBe('Child');
      const raw = JSON.stringify(await (await openLocalDb(USER)).getAll('snapshots'));
      expect(raw).not.toContain('body');
      expect(raw).not.toContain('htmlContent');
    });

    it('keeps one tree per workspace', async () => {
      await saveTreeSnapshot(USER, ORG, tree);
      expect(await loadTreeSnapshot(USER, 'org-2')).toBeNull();
    });
  });
});
