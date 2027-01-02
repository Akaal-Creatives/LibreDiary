import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { setActivePinia, createPinia } from 'pinia';
import type { Organization, User } from '@librediary/shared';
import { useAuthStore } from '../auth';
import { KeepOfflineError, useOfflineStore } from '../offline';
import { closeLocalDb } from '@/services/local-db';
import { openLocalDoc } from '@/services/local-ydoc';
import { i18n } from '@/i18n';
import { OFFLINE_SETTINGS_STORAGE_KEY, OfflineCacheFullError } from '@/services/offline-cache';
import { baseAllowsEditing, readBase } from '@/services/offline-base';

// The provider "syncs" by writing the server's content into the doc.
const providerSpy = vi.hoisted(() => ({
  created: [] as string[],
  destroyed: 0,
  serverText: 'from the server',
  fail: false,
}));

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: class {
    constructor(opts: {
      name: string;
      document: Y.Doc;
      onSynced: (e: { state: boolean }) => void;
      onAuthenticationFailed: (e: { reason: string }) => void;
    }) {
      providerSpy.created.push(opts.name);
      setTimeout(() => {
        if (providerSpy.fail) return opts.onAuthenticationFailed({ reason: 'denied' });
        opts.document.getText('t').insert(0, providerSpy.serverText);
        opts.onSynced({ state: true });
      }, 0);
    }
    destroy() {
      providerSpy.destroyed++;
    }
  },
}));

const pageState = vi.hoisted(() => ({
  getPage: vi.fn(),
}));
vi.mock('@/services/pages.service', () => ({ pagesService: pageState }));

const held = vi.hoisted(() => ({ key: null as Uint8Array | null }));
vi.mock('@/composables/useWorkspaceCipher', async (original) => ({
  ...(await (
    await import('@/test/cipher-mocks')
  ).cipherMocks(original, () =>
    held.key ? { kind: 'key', key: held.key, keyEpoch: 1 } : { kind: 'locked' }
  )),
  workspaceCipher: vi.fn().mockResolvedValue(null),
}));
import { workspaceCipher } from '@/composables/useWorkspaceCipher';
import { generateKey } from '@librediary/shared/crypto';
import { useEncryption } from '@/composables/useEncryption';
import { openLocalDb } from '@/services/local-db';
import { listCachedPages, openCachedDoc } from '@/services/offline-cache';
import { useToast } from '@/composables/useToast';

function signIn(isEncrypted = false) {
  const auth = useAuthStore();
  auth.user = { id: 'user-1' } as User;
  auth.organizations = [{ id: 'org-1', isEncrypted } as Organization];
  auth.currentOrganizationId = 'org-1';
}

async function localText(pageId: string, lineage: string | null = 'L1'): Promise<string> {
  const doc = new Y.Doc();
  const p = await openLocalDoc(doc, {
    userId: 'user-1',
    orgId: 'org-1',
    pageId,
    cipher: null,
    lineage,
  });
  await p.destroy();
  return doc.getText('t').toString();
}

describe('offline store', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    setActivePinia(createPinia());
    providerSpy.created = [];
    providerSpy.destroyed = 0;
    providerSpy.fail = false;
    pageState.getPage.mockResolvedValue({ page: { syncState: 'SYNCED', yjsLineage: 'L1' } });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeLocalDb();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each(['LEGACY', 'NEEDS_CHOICE'])(
    'opens no provider for a %s page, and keeps nothing new',
    async (syncState) => {
      signIn();
      pageState.getPage.mockResolvedValue({ page: { syncState, yjsLineage: null } });
      const store = useOfflineStore();

      await expect(store.toggleKeep('page-1')).rejects.toThrow('does not sync');

      expect(providerSpy.created).toEqual([]);
      expect(await listCachedPages('user-1')).toEqual([]);
    }
  );

  // The records of the store may not be read yet: an existing copy must survive
  it.each([
    ['the page state cannot be fetched', () => pageState.getPage.mockRejectedValue(new Error('x'))],
    [
      'the page does not sync',
      () => pageState.getPage.mockResolvedValue({ page: { syncState: 'LEGACY' } }),
    ],
    ['the server sync fails', () => (providerSpy.fail = true)],
  ])('keeps an existing device copy when %s', async (_case, breakDownload) => {
    signIn();
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
    });
    doc.getText('t').insert(0, 'only on this device');
    await copy.destroy();
    breakDownload();

    await expect(useOfflineStore().downloadPage('page-1')).rejects.toThrow();

    expect(await localText('page-1', null)).toBe('only on this device');
  });

  it('never merges the copy of before into the copy of the live history', async () => {
    signIn();
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
    });
    doc.getText('t').insert(0, 'typed before the page was live');
    await copy.destroy();

    await useOfflineStore().downloadPage('page-1');

    expect(await localText('page-1', 'L1')).toBe('from the server');
    expect(await localText('page-1', null)).toBe('typed before the page was live');
  });

  it('downloads a page that was never opened, then keeps it', async () => {
    signIn();
    const store = useOfflineStore();

    await expect(store.toggleKeep('page-1')).resolves.toBe(true);

    expect(providerSpy.created).toEqual(['org-1/page-1/L1']);
    expect(providerSpy.destroyed).toBe(1);
    expect(store.keptPageIds.has('page-1')).toBe(true);
    expect(await localText('page-1')).toBe('from the server');
  });

  it('keeps the state that it synced as the base of the next offline edits', async () => {
    signIn();
    await useOfflineStore().toggleKeep('page-1');

    const base = await readBase({
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      lineage: 'L1',
      cipher: null,
    });
    expect(base).not.toBeNull();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, base!);
    expect(doc.getText('t').toString()).toBe('from the server');
    expect(
      await baseAllowsEditing({ userId: 'user-1', orgId: 'org-1', pageId: 'page-1', lineage: 'L1' })
    ).toBe(true);
  });

  it('never sends the offline edits of a kept page that the server changed too', async () => {
    signIn();
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    // The device edits the copy offline, and the server moves on
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, {
      userId: 'user-1',
      orgId: 'org-1',
      pageId: 'page-1',
      cipher: null,
      lineage: 'L1',
    });
    doc.getText('t').insert(0, 'offline edit ');
    await copy.destroy();
    providerSpy.serverText = 'newer ';
    providerSpy.created = [];

    await store.syncKeptPages();

    // One provider read the server on a document of its own; none carried the copy
    expect(providerSpy.created).toHaveLength(1);
    const text = await localText('page-1');
    expect(text).toContain('offline edit');
    expect(text).not.toContain('newer');
    providerSpy.serverText = 'from the server';
  });

  it('refreshes a kept page with no offline edits with no extra read of the server', async () => {
    signIn();
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    providerSpy.serverText = 'newer ';
    providerSpy.created = [];

    await store.syncKeptPages();

    expect(providerSpy.created).toHaveLength(1);
    expect(await localText('page-1')).toContain('newer');
    providerSpy.serverText = 'from the server';
  });

  it('stops keeping a kept page without a download', async () => {
    signIn();
    const store = useOfflineStore();
    await store.toggleKeep('page-1');

    await expect(store.toggleKeep('page-1')).resolves.toBe(false);

    expect(providerSpy.created).toHaveLength(1);
    expect(store.keptPageIds.has('page-1')).toBe(false);
  });

  it('refuses to download offline', async () => {
    signIn();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const store = useOfflineStore();

    const error = await store.toggleKeep('page-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KeepOfflineError);
    expect((error as KeepOfflineError).reason).toBe('offline');
    expect(store.keptPageIds.size).toBe(0);
  });

  it('refuses to download in a locked encrypted workspace (D1)', async () => {
    signIn(true);
    const store = useOfflineStore();

    const error = await store.toggleKeep('page-1').catch((e: unknown) => e);

    expect((error as KeepOfflineError).reason).toBe('locked');
    expect(providerSpy.created).toEqual([]);
  });

  it('refuses to keep a page that does not fit in the limit', async () => {
    signIn();
    localStorage.setItem(
      OFFLINE_SETTINGS_STORAGE_KEY,
      JSON.stringify({ cacheLimitBytes: 5, autoSync: true })
    );
    const store = useOfflineStore();

    await expect(store.toggleKeep('page-1')).rejects.toBeInstanceOf(OfflineCacheFullError);
    expect(store.keptPageIds.size).toBe(0);
  });

  it('a failed download keeps nothing', async () => {
    signIn();
    providerSpy.fail = true;
    const store = useOfflineStore();

    await expect(store.toggleKeep('page-1')).rejects.toThrow('denied');
    expect(store.keptPageIds.size).toBe(0);
    expect(providerSpy.destroyed).toBe(1);
  });

  it('auto-sync updates the kept pages, and does nothing when off', async () => {
    signIn();
    const store = useOfflineStore();
    await store.toggleKeep('page-1');
    providerSpy.serverText = 'newer ';

    store.updateAutoSync(false);
    store.autoSync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(providerSpy.created).toHaveLength(1);

    store.updateAutoSync(true);
    await store.syncKeptPages();
    expect(providerSpy.created).toHaveLength(2);
    expect(await localText('page-1')).toContain('newer');
    providerSpy.serverText = 'from the server';
  });

  it('a failed first download leaves no copy, so the next keep downloads again', async () => {
    signIn();
    providerSpy.fail = true;
    const store = useOfflineStore();
    await expect(store.toggleKeep('page-1')).rejects.toThrow('denied');
    expect(store.records).toEqual([]);

    providerSpy.fail = false;
    await store.toggleKeep('page-1');

    expect(providerSpy.created).toHaveLength(2);
    expect(await localText('page-1')).toBe('from the server');
  });

  it('offline, keeps only a copy that has content', async () => {
    signIn();
    const store = useOfflineStore();
    // Opened offline once: an empty copy
    const empty = new Y.Doc();
    await (
      await openLocalDoc(empty, {
        userId: 'user-1',
        orgId: 'org-1',
        pageId: 'page-empty',
        cipher: null,
      })
    ).destroy();
    // Downloaded earlier: a copy with content
    await store.downloadPage('page-full');
    await store.refresh();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

    await expect(store.toggleKeep('page-empty')).rejects.toBeInstanceOf(KeepOfflineError);
    await expect(store.toggleKeep('page-full')).resolves.toBe(true);
    expect([...store.keptPageIds]).toEqual(['page-full']);
  });

  it('keeps a page of an unlocked encrypted workspace encrypted (D1)', async () => {
    signIn(true);
    const key = await generateKey();
    const { encryptBinary, decryptBinary } = useEncryption();
    vi.mocked(workspaceCipher).mockResolvedValueOnce({
      encrypt: (d) => encryptBinary(d, { key, keyEpoch: 1 }),
      decrypt: ({ sealed }) => decryptBinary(sealed, key),
    });
    held.key = key;
    const store = useOfflineStore();

    await store.toggleKeep('page-1');

    const sealed = await (await openLocalDb('user-1')).get('encryptedDocs', 'org-1/page-1@L1');
    expect(sealed).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(sealed)).not.toContain('from the server');
    const names = (await indexedDB.databases()).map((d) => d.name);
    expect(names.some((n) => n?.startsWith('librediary:ydoc:'))).toBe(false);
    expect(store.keptPageIds.has('page-1')).toBe(true);
    held.key = null;
  });

  it('online, keeping a page with an empty copy downloads it first', async () => {
    signIn();
    const empty = new Y.Doc();
    await (
      await openLocalDoc(empty, {
        userId: 'user-1',
        orgId: 'org-1',
        pageId: 'page-1',
        cipher: null,
      })
    ).destroy();
    const store = useOfflineStore();
    await store.refresh();

    await store.toggleKeep('page-1');

    expect(providerSpy.created).toEqual(['org-1/page-1/L1']);
    expect(await localText('page-1')).toBe('from the server');
  });

  describe('kept pages over the limit', () => {
    const { toasts, removeToast } = useToast();
    const warnings = () => toasts.value.filter((toast) => toast.type === 'warning');

    function storeLimit(cacheLimitBytes: number) {
      localStorage.setItem(
        OFFLINE_SETTINGS_STORAGE_KEY,
        JSON.stringify({ cacheLimitBytes, autoSync: true })
      );
    }

    /** A store with one kept page and room for it to grow by less than 1000 bytes. */
    async function keptStore() {
      signIn();
      storeLimit(1000);
      const store = useOfflineStore();
      await store.toggleKeep('page-1');
      return store;
    }

    async function grow(store: ReturnType<typeof useOfflineStore>) {
      providerSpy.serverText = 'x'.repeat(2000);
      await store.syncKeptPages();
    }

    beforeEach(() => {
      for (const toast of [...toasts.value]) removeToast(toast.id);
      providerSpy.serverText = 'from the server';
    });

    afterEach(() => {
      providerSpy.serverText = 'from the server';
    });

    it('is false at the limit and true one byte above', async () => {
      signIn();
      const setup = useOfflineStore();
      await setup.toggleKeep('page-1');
      const bytes = setup.keptBytes;

      storeLimit(bytes);
      setActivePinia(createPinia());
      signIn();
      const atLimit = useOfflineStore();
      await atLimit.refresh();
      expect(atLimit.keptOverLimit).toBe(false);
      expect(warnings()).toHaveLength(0);

      storeLimit(bytes - 1);
      setActivePinia(createPinia());
      signIn();
      const above = useOfflineStore();
      await above.refresh();
      expect(above.keptOverLimit).toBe(true);
    });

    it('warns once when a sync grows a kept page, and deletes nothing kept', async () => {
      const store = await keptStore();
      expect(store.keptOverLimit).toBe(false);

      await grow(store);

      expect(store.keptOverLimit).toBe(true);
      expect(warnings().map((toast) => toast.message)).toEqual([
        i18n.global.t('offline.keptOverLimitToast'),
      ]);
      const records = await listCachedPages('user-1');
      expect(records.map((r) => [r.pageId, r.kept])).toEqual([['page-1', true]]);
      expect(await localText('page-1')).toContain('x'.repeat(2000));

      await store.syncKeptPages();

      expect(store.keptOverLimit).toBe(true);
      expect(warnings()).toHaveLength(1);
    });

    it('warns when an edit grows a kept page, once its copy closes', async () => {
      const store = await keptStore();
      const doc = new Y.Doc();
      const target = { userId: 'user-1', orgId: 'org-1', pageId: 'page-1', cipher: null };
      const copy = store.refreshAfterClose(await openCachedDoc(doc, target));
      doc.getText('t').insert(0, 'x'.repeat(2000));

      await copy.destroy();

      expect(store.keptOverLimit).toBe(true);
      expect(warnings()).toHaveLength(1);
      const records = await listCachedPages('user-1');
      expect(records.map((r) => [r.pageId, r.kept])).toEqual([['page-1', true]]);
    });

    it('clears when the limit is raised, and warns again at the next crossing', async () => {
      const store = await keptStore();
      await grow(store);

      await store.updateCacheLimit(1_000_000);
      expect(store.keptOverLimit).toBe(false);

      await store.updateCacheLimit(store.keptBytes);
      providerSpy.serverText = 'y'.repeat(100);
      await store.syncKeptPages();

      expect(store.keptOverLimit).toBe(true);
      expect(warnings()).toHaveLength(2);
    });

    it('clears when a page is no longer kept, and warns again at the next crossing', async () => {
      const store = await keptStore();
      await grow(store);

      await store.toggleKeep('page-1');
      expect(store.keptOverLimit).toBe(false);

      providerSpy.serverText = 'from the server';
      await store.toggleKeep('page-2');
      await grow(store);

      expect(store.keptOverLimit).toBe(true);
      expect(warnings()).toHaveLength(2);
    });
  });
});
