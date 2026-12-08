import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, nextTick, reactive, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useOfflineQueue, _resetOfflineQueue } from '../useOfflineQueue';
import { usePagesStore } from '@/stores/pages';
import { viewEpoch } from '../viewEpoch';
import { useToast } from '../useToast';
import { ApiError } from '@/services/api';
import { i18n } from '@/i18n';

// Reactive, so that the composable's watch sees changes
const authState = reactive({
  currentOrganizationId: 'org-1' as string | null,
  currentOrganization: { id: 'org-1', isEncrypted: false },
  user: { id: 'user-1' },
  // The current org, plus a plain org-2 for the cross-org tests
  get organizations() {
    const current = this.currentOrganization;
    return current.id === 'org-2' ? [current] : [current, { id: 'org-2', isEncrypted: false }];
  },
});
// A reversible stand-in for sealing, so stored text can be checked for plaintext
const fakeSeal = (text: string) => ({
  ciphertext: btoa(text.split('').reverse().join('')),
  nonce: 'n',
  senderPublicKey: 'eph',
});
const encryptionState = {
  isUnlocked: ref(false),
  getWorkspaceKey: vi.fn(),
  sealForSelf: vi.fn(async (text: string) => fakeSeal(text)),
  openSealed: vi.fn(async (sealed: { ciphertext: string }) =>
    atob(sealed.ciphertext).split('').reverse().join('')
  ),
  prefetchOwnPublicKey: vi.fn(async () => {}),
};

vi.mock('@/stores/auth', () => ({
  useAuthStore: vi.fn(() => authState),
}));

vi.mock('@/composables/useEncryption', () => ({
  useEncryption: vi.fn(() => encryptionState),
}));

vi.mock('@/services', () => ({
  pagesService: {
    createPage: vi.fn(),
    getPageTree: vi.fn(),
  },
}));

const emptyPage = { htmlContent: null, contentRevision: 0 } as never;

function withSetup<T>(composableFn: () => T): { result: T; unmount: () => void } {
  let result!: T;
  const TestComponent = defineComponent({
    setup() {
      result = composableFn();
      return () => h('div');
    },
  });
  const wrapper = mount(TestComponent);
  return { result, unmount: () => wrapper.unmount() };
}

describe('useOfflineQueue', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    _resetOfflineQueue();
    localStorage.clear();
    authState.currentOrganizationId = 'org-1';
    authState.currentOrganization = { id: 'org-1', isEncrypted: false };
    encryptionState.isUnlocked.value = false;
    encryptionState.getWorkspaceKey.mockResolvedValue(new Uint8Array(32));
    encryptionState.sealForSelf.mockImplementation(async (text: string) => fakeSeal(text));
    encryptionState.openSealed.mockImplementation(async (sealed: { ciphertext: string }) =>
      atob(sealed.ciphertext).split('').reverse().join('')
    );

    // Default: online
    Object.defineProperty(navigator, 'onLine', {
      writable: true,
      value: true,
    });
  });

  afterEach(() => {
    _resetOfflineQueue();
    vi.restoreAllMocks();
  });

  it('should return the expected API shape', () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());

    expect(result).toHaveProperty('pending');
    expect(result).toHaveProperty('processing');
    expect(result).toHaveProperty('enqueue');
    expect(result).toHaveProperty('processQueue');
    expect(result).toHaveProperty('remove');
    expect(result).toHaveProperty('clear');

    unmount();
  });

  it('should enqueue a capture and persist to localStorage', async () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());

    const id = await result.enqueue({
      title: 'Test note',
      body: 'Some body text',
      parentId: null,
      orgId: 'org-1',
    });

    expect(id).toMatch(/^capture-/);
    expect(result.pending.value).toHaveLength(1);
    expect(result.pending.value[0]!.title).toBe('Test note');

    const stored = JSON.parse(localStorage.getItem('librediary:offline-queue') ?? '[]');
    expect(stored).toHaveLength(1);

    unmount();
  });

  it('should process queued items by creating pages', async () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());
    const pagesStore = usePagesStore();

    vi.spyOn(pagesStore, 'createPage').mockResolvedValue({
      id: 'new-page',
      title: 'Test note',
    } as never);

    result.enqueue({
      title: 'Test note',
      body: '',
      parentId: 'parent-1',
      orgId: 'org-1',
    });

    const processed = await result.processQueue();

    expect(processed).toBe(1);
    expect(result.pending.value).toHaveLength(0);
    expect(pagesStore.createPage).toHaveBeenCalledWith({
      title: 'Test note',
      parentId: 'parent-1',
    });

    unmount();
  });

  it('should keep failed items in the queue', async () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());
    const pagesStore = usePagesStore();

    vi.spyOn(pagesStore, 'createPage').mockRejectedValue(new Error('Network error'));

    result.enqueue({
      title: 'Will fail',
      body: '',
      parentId: null,
      orgId: 'org-1',
    });

    const processed = await result.processQueue();

    expect(processed).toBe(0);
    expect(result.pending.value).toHaveLength(1);

    unmount();
  });

  it('should remove a specific capture by id', async () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());

    const id1 = await result.enqueue({ title: 'First', body: '', parentId: null, orgId: 'org-1' });
    result.enqueue({ title: 'Second', body: '', parentId: null, orgId: 'org-1' });

    result.remove(id1);

    expect(result.pending.value).toHaveLength(1);
    expect(result.pending.value[0]!.title).toBe('Second');

    unmount();
  });

  it('should clear all captures', () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());

    result.enqueue({ title: 'First', body: '', parentId: null, orgId: 'org-1' });
    result.enqueue({ title: 'Second', body: '', parentId: null, orgId: 'org-1' });

    result.clear();

    expect(result.pending.value).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem('librediary:offline-queue') ?? '[]')).toHaveLength(0);

    unmount();
  });

  it('should load existing queue from localStorage on init', () => {
    const existing = [
      {
        id: 'capture-1',
        title: 'Existing',
        body: '',
        parentId: null,
        orgId: 'org-1',
        createdAt: new Date().toISOString(),
      },
    ];
    localStorage.setItem('librediary:offline-queue', JSON.stringify(existing));

    // Prevent auto-processing on mount
    Object.defineProperty(navigator, 'onLine', { writable: true, value: false });

    const { result, unmount } = withSetup(() => useOfflineQueue());

    expect(result.pending.value).toHaveLength(1);
    expect(result.pending.value[0]!.title).toBe('Existing');

    unmount();
  });

  it('should not process queue concurrently', async () => {
    const { result, unmount } = withSetup(() => useOfflineQueue());
    const pagesStore = usePagesStore();

    let resolveCreate!: (value: unknown) => void;
    vi.spyOn(pagesStore, 'createPage').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        })
    );

    result.enqueue({ title: 'Item', body: '', parentId: null, orgId: 'org-1' });

    const promise1 = result.processQueue();
    const promise2 = result.processQueue(); // Should return 0 immediately

    resolveCreate({ id: 'new-page', title: 'Item' });

    const [count1, count2] = await Promise.all([promise1, promise2]);
    expect(count1).toBe(1);
    expect(count2).toBe(0);

    unmount();
  });

  describe('replay keeps body and orgId', () => {
    beforeEach(() => {
      vi.spyOn(usePagesStore(), 'fetchPage').mockResolvedValue(emptyPage);
    });

    it('writes the body as escaped HTML paragraphs after creating the page', async () => {
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'new-page' } as never);
      const update = vi.spyOn(pagesStore, 'updatePageData').mockResolvedValue({} as never);

      result.enqueue({
        title: 'Note',
        body: 'first line\n\nsecond <b>line</b> & more',
        parentId: null,
        orgId: 'org-1',
      });

      expect(await result.processQueue()).toBe(1);
      expect(update).toHaveBeenCalledWith('new-page', {
        htmlContent: '<p>first line</p><p>second &lt;b&gt;line&lt;/b&gt; &amp; more</p>',
        expectedRevision: 0,
        source: 'quick-capture',
      });
      expect(result.pending.value).toHaveLength(0);
      unmount();
    });

    it('does not write content when the body is empty', async () => {
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'new-page' } as never);
      const update = vi.spyOn(pagesStore, 'updatePageData');

      result.enqueue({ title: 'Note', body: '   ', parentId: null, orgId: 'org-1' });

      expect(await result.processQueue()).toBe(1);
      expect(update).not.toHaveBeenCalled();
      unmount();
    });

    it('leaves a capture for another organisation in the queue', async () => {
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      const create = vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'p' } as never);

      result.enqueue({ title: 'Other org', body: '', parentId: null, orgId: 'org-2' });
      result.enqueue({ title: 'This org', body: '', parentId: null, orgId: 'org-1' });

      expect(await result.processQueue()).toBe(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith({ title: 'This org', parentId: undefined });
      expect(result.pending.value.map((q) => q.orgId)).toEqual(['org-2']);
      unmount();
    });

    it('replays a capture once its organisation becomes current', async () => {
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      const create = vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'p' } as never);

      result.enqueue({ title: 'Other org', body: '', parentId: null, orgId: 'org-2' });
      expect(await result.processQueue()).toBe(0);

      authState.currentOrganizationId = 'org-2';
      authState.currentOrganization = { id: 'org-2', isEncrypted: false };
      expect(await result.processQueue()).toBe(1);
      expect(create).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('never stores the body of an encrypted-org capture as plaintext (#417)', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      const { result, unmount } = withSetup(() => useOfflineQueue());

      await result.enqueue({
        title: 'Secret',
        body: 'my secret text',
        parentId: null,
        orgId: 'org-1',
      });

      const raw = localStorage.getItem('librediary:offline-queue') ?? '';
      expect(raw).not.toContain('my secret text');
      expect(encryptionState.sealForSelf).toHaveBeenCalledWith('my secret text', 'user-1');
      const stored = JSON.parse(raw);
      expect(stored[0].body).toBe('');
      expect(stored[0].sealedBody).toEqual(fakeSeal('my secret text'));
      unmount();
    });

    it('keeps the body of a plain-org capture readable', async () => {
      const { result, unmount } = withSetup(() => useOfflineQueue());

      await result.enqueue({ title: 'Plain', body: 'plain text', parentId: null, orgId: 'org-1' });

      expect(encryptionState.sealForSelf).not.toHaveBeenCalled();
      expect(localStorage.getItem('librediary:offline-queue')).toContain('plain text');
      unmount();
    });

    it('stores nothing and throws when the body cannot be sealed', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      encryptionState.sealForSelf.mockRejectedValue(new Error('No public key'));
      const { result, unmount } = withSetup(() => useOfflineQueue());

      await expect(
        result.enqueue({ title: 'Secret', body: 'my secret text', parentId: null, orgId: 'org-1' })
      ).rejects.toThrow('No public key');

      expect(result.pending.value).toHaveLength(0);
      expect(localStorage.getItem('librediary:offline-queue') ?? '').not.toContain('my secret');
      unmount();
    });

    it('seals plaintext bodies left in storage by an older version', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      Object.defineProperty(navigator, 'onLine', { writable: true, value: false });
      localStorage.setItem(
        'librediary:offline-queue',
        JSON.stringify([
          {
            id: 'old',
            title: 'Old',
            body: 'old secret',
            parentId: null,
            orgId: 'org-1',
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ])
      );
      const { unmount } = withSetup(() => useOfflineQueue());
      await flushPromises();

      const raw = localStorage.getItem('librediary:offline-queue') ?? '';
      expect(raw).not.toContain('old secret');
      expect(JSON.parse(raw)[0].sealedBody).toEqual(fakeSeal('old secret'));
      unmount();
    });

    it('keeps a capture whose sealed body cannot be opened, and sends the next one', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      encryptionState.isUnlocked.value = true;
      Object.defineProperty(navigator, 'onLine', { writable: true, value: false });
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      const create = vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'p' } as never);
      vi.spyOn(pagesStore, 'updatePageData').mockResolvedValue({} as never);
      await result.enqueue({ title: 'Broken', body: 'a', parentId: null, orgId: 'org-1' });
      await result.enqueue({ title: 'Fine', body: 'b', parentId: null, orgId: 'org-1' });
      encryptionState.openSealed.mockRejectedValueOnce(new Error('wrong key'));
      Object.defineProperty(navigator, 'onLine', { writable: true, value: true });

      expect(await result.processQueue()).toBe(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Fine' }));
      expect(result.pending.value.map((q) => q.title)).toEqual(['Broken']);
      unmount();
    });

    it('keeps a capture with a body queued while an encrypted org is locked', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      const create = vi.spyOn(pagesStore, 'createPage');
      const update = vi.spyOn(pagesStore, 'updatePageData');

      await result.enqueue({
        title: 'Secret',
        body: 'secret text',
        parentId: null,
        orgId: 'org-1',
      });

      expect(await result.processQueue()).toBe(0);
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(result.pending.value).toHaveLength(1);
      unmount();
    });

    it('replays an encrypted-org capture once unlocked', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      encryptionState.isUnlocked.value = true;
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'p' } as never);
      const update = vi.spyOn(pagesStore, 'updatePageData').mockResolvedValue({} as never);

      await result.enqueue({
        title: 'Secret',
        body: 'secret text',
        parentId: null,
        orgId: 'org-1',
      });

      expect(await result.processQueue()).toBe(1);
      expect(update).toHaveBeenCalledWith('p', {
        htmlContent: '<p>secret text</p>',
        expectedRevision: 0,
        source: 'quick-capture',
      });
      unmount();
    });

    it('does not create the page twice when the body write fails', async () => {
      const { result, unmount } = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      const create = vi
        .spyOn(pagesStore, 'createPage')
        .mockResolvedValue({ id: 'created-once' } as never);
      const update = vi
        .spyOn(pagesStore, 'updatePageData')
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({} as never);

      result.enqueue({ title: 'Note', body: 'text', parentId: null, orgId: 'org-1' });

      expect(await result.processQueue()).toBe(0);
      expect(result.pending.value[0]!.pageId).toBe('created-once');
      const stored = JSON.parse(localStorage.getItem('librediary:offline-queue') ?? '[]');
      expect(stored[0].pageId).toBe('created-once');

      expect(await result.processQueue()).toBe(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenLastCalledWith('created-once', {
        htmlContent: '<p>text</p>',
        expectedRevision: 0,
        source: 'quick-capture',
      });
      unmount();
    });
  });

  describe('replay triggers', () => {
    function setup() {
      const view = withSetup(() => useOfflineQueue());
      const pagesStore = usePagesStore();
      vi.spyOn(pagesStore, 'fetchPage').mockResolvedValue(emptyPage);
      const create = vi.spyOn(pagesStore, 'createPage').mockResolvedValue({ id: 'p' } as never);
      vi.spyOn(pagesStore, 'updatePageData').mockResolvedValue({} as never);
      return { ...view, create };
    }

    async function lockedWithOneCapture() {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      const view = setup();
      await view.result.enqueue({ title: 'Secret', body: 'text', parentId: null, orgId: 'org-1' });
      return view;
    }

    const setOnline = (value: boolean) =>
      Object.defineProperty(navigator, 'onLine', { writable: true, value });

    it('sends a held capture when the workspace unlocks', async () => {
      const { result, create, unmount } = await lockedWithOneCapture();

      encryptionState.isUnlocked.value = true;
      await flushPromises();

      expect(create).toHaveBeenCalledTimes(1);
      expect(result.pending.value).toHaveLength(0);
      unmount();
    });

    it('sends a held capture when its workspace becomes current', async () => {
      const { result, create, unmount } = setup();
      result.enqueue({ title: 'Other', body: '', parentId: null, orgId: 'org-2' });

      authState.currentOrganizationId = 'org-2';
      authState.currentOrganization = { id: 'org-2', isEncrypted: false };
      await flushPromises();

      expect(create).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('retries when a later unlock completes, as after an access grant', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      encryptionState.isUnlocked.value = true;
      const { result, create, unmount } = setup();
      result.enqueue({ title: 'Held', body: '', parentId: null, orgId: 'org-1' });

      viewEpoch.value++;
      await flushPromises();

      expect(create).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('creates no page for a body until the member holds the key', async () => {
      authState.currentOrganization = { id: 'org-1', isEncrypted: true };
      encryptionState.isUnlocked.value = true;
      encryptionState.getWorkspaceKey.mockResolvedValue(null);
      const { result, create, unmount } = setup();
      await result.enqueue({ title: 'Secret', body: 'text', parentId: null, orgId: 'org-1' });
      await result.enqueue({ title: 'Title only', body: '', parentId: null, orgId: 'org-1' });

      expect(await result.processQueue()).toBe(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(result.pending.value.map((q) => q.title)).toEqual(['Secret']);

      encryptionState.getWorkspaceKey.mockResolvedValue(new Uint8Array(32));
      viewEpoch.value++;
      await flushPromises();
      expect(result.pending.value).toHaveLength(0);
      unmount();
    });

    it('does not run while offline', async () => {
      setOnline(false);
      const { create, unmount } = await lockedWithOneCapture();

      encryptionState.isUnlocked.value = true;
      await flushPromises();

      expect(create).not.toHaveBeenCalled();
      unmount();
    });

    it('sends a capture once when two triggers arrive at once', async () => {
      const { create, unmount } = await lockedWithOneCapture();

      encryptionState.isUnlocked.value = true;
      await nextTick();
      viewEpoch.value++;
      await flushPromises();

      expect(create).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('runs again for a trigger that arrives during a run', async () => {
      const { result, create, unmount } = setup();
      let release!: () => void;
      create.mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve({ id: 'a' } as never)))
      );
      result.enqueue({ title: 'First', body: '', parentId: null, orgId: 'org-1' });
      result.enqueue({ title: 'Second', body: '', parentId: null, orgId: 'org-2' });

      const run = result.processQueue();
      authState.currentOrganizationId = 'org-2';
      authState.currentOrganization = { id: 'org-2', isEncrypted: false };
      await nextTick();
      release();
      await run;

      expect(create).toHaveBeenCalledTimes(2);
      expect(result.pending.value).toHaveLength(0);
      unmount();
    });

    it('does not send the next capture after a workspace switch mid-run', async () => {
      const { result, create, unmount } = setup();
      create.mockImplementationOnce(async () => {
        authState.currentOrganizationId = 'org-2';
        return { id: 'a' } as never;
      });
      result.enqueue({ title: 'First', body: '', parentId: null, orgId: 'org-1' });
      result.enqueue({ title: 'Second', body: '', parentId: null, orgId: 'org-1' });

      await result.processQueue();
      await flushPromises();

      expect(create).toHaveBeenCalledTimes(1);
      expect(result.pending.value.map((q) => q.title)).toEqual(['Second']);
      unmount();
    });

    it('does not write a body after a switch between page and body', async () => {
      const { result, create, unmount } = setup();
      const update = vi.spyOn(usePagesStore(), 'updatePageData');
      create.mockImplementationOnce(async () => {
        authState.currentOrganizationId = 'org-2';
        return { id: 'a' } as never;
      });
      result.enqueue({ title: 'Note', body: 'text', parentId: null, orgId: 'org-1' });

      await result.processQueue();

      expect(update).not.toHaveBeenCalled();
      expect(result.pending.value[0]!.pageId).toBe('a');
      unmount();
    });
  });

  describe('capture body and the page revision', () => {
    const changed = () => new ApiError('CONTENT_CHANGED', 'changed');

    function setup(...pages: { htmlContent: string | null; contentRevision: number }[]) {
      const view = withSetup(() => useOfflineQueue());
      const store = usePagesStore();
      const create = vi.spyOn(store, 'createPage').mockResolvedValue({ id: 'new' } as never);
      const read = vi.spyOn(store, 'fetchPage');
      for (const page of pages) read.mockResolvedValueOnce(page as never);
      const update = vi.spyOn(store, 'updatePageData').mockResolvedValue({} as never);
      const enqueue = (pageId?: string, body = 'mine') =>
        view.result.enqueue({ title: 'N', body, parentId: null, orgId: 'org-1', pageId });
      return { ...view, store, create, read, update, enqueue };
    }

    it('appends to the text the page holds now, from a fresh read', async () => {
      const q = setup({ htmlContent: '<p>theirs</p>', contentRevision: 7 });
      q.enqueue('p1');

      expect(await q.result.processQueue()).toBe(1);
      expect(q.read).toHaveBeenCalledWith('p1', { fresh: true });
      expect(q.update).toHaveBeenCalledWith('p1', {
        htmlContent: '<p>theirs</p><p>mine</p>',
        expectedRevision: 7,
        source: 'quick-capture',
      });
      q.unmount();
    });

    it('reads again and appends once more after a refusal', async () => {
      const q = setup(
        { htmlContent: '<p>a</p>', contentRevision: 1 },
        { htmlContent: '<p>b</p>', contentRevision: 2 }
      );
      q.update.mockRejectedValueOnce(changed());
      q.enqueue('p1');

      expect(await q.result.processQueue()).toBe(1);
      expect(q.update).toHaveBeenLastCalledWith('p1', {
        htmlContent: '<p>b</p><p>mine</p>',
        expectedRevision: 2,
        source: 'quick-capture',
      });
      q.unmount();
    });

    it('keeps a twice refused capture, says so, and sends the ones behind it', async () => {
      const q = setup(
        { htmlContent: '<p>a</p>', contentRevision: 1 },
        { htmlContent: '<p>b</p>', contentRevision: 2 },
        { htmlContent: null, contentRevision: 0 }
      );
      q.update.mockRejectedValueOnce(changed()).mockRejectedValueOnce(changed());
      q.enqueue('p1');
      q.enqueue('p2', 'next');

      expect(await q.result.processQueue()).toBe(1);
      expect(q.update).toHaveBeenCalledTimes(3);
      expect(q.result.pending.value.map((item) => item.body)).toEqual(['mine']);
      expect(useToast().toasts.value.at(-1)).toMatchObject({
        type: 'error',
        message: i18n.global.t('quickCapture.pageChanged'),
      });
      q.unmount();
    });

    it('counts a capture as sent when the live page kept it as an incoming copy', async () => {
      const q = setup({ htmlContent: '<p>a</p>', contentRevision: 1 });
      q.update.mockRejectedValueOnce(new ApiError('STORED_AS_INCOMING_COPY', 'kept'));
      q.enqueue('p1');

      expect(await q.result.processQueue()).toBe(1);
      expect(q.update).toHaveBeenCalledTimes(1);
      expect(q.result.pending.value).toEqual([]);
      expect(useToast().toasts.value.at(-1)).toMatchObject({
        type: 'info',
        message: i18n.global.t('pageBody.storedForReview'),
      });
      q.unmount();
    });

    it.each([
      ['INCOMING_COPY_TOO_LARGE', 'tooLarge'],
      ['TOO_MANY_INCOMING_COPIES', 'tooMany'],
    ])(
      'keeps a capture that %s refused, says why, and sends the ones behind it',
      async (code, key) => {
        const q = setup(
          { htmlContent: '<p>a</p>', contentRevision: 1 },
          { htmlContent: null, contentRevision: 0 }
        );
        q.update.mockRejectedValueOnce(new ApiError(code, 'refused'));
        q.enqueue('p1');
        q.enqueue('p2', 'next');

        expect(await q.result.processQueue()).toBe(1);
        expect(q.result.pending.value.map((item) => item.body)).toEqual(['mine']);
        expect(useToast().toasts.value.at(-1)).toMatchObject({
          type: 'error',
          message: i18n.global.t(`quickCapture.${key}`),
        });
        q.unmount();
      }
    );

    it('does not append a capture the page already holds', async () => {
      const q = setup({ htmlContent: '<p>mine</p>', contentRevision: 3 });
      q.enqueue('p1');

      expect(await q.result.processQueue()).toBe(1);
      expect(q.update).not.toHaveBeenCalled();
      q.unmount();
    });

    it('never appends to text it cannot read, and keeps the capture', async () => {
      const q = setup({ htmlContent: 'CIPHERTEXT', contentRevision: 3 });
      vi.spyOn(q.store, 'isCiphertext').mockReturnValue(true);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      q.enqueue('p1');

      expect(await q.result.processQueue()).toBe(0);
      expect(q.update).not.toHaveBeenCalled();
      expect(q.result.pending.value).toHaveLength(1);
      q.unmount();
    });
  });
});
