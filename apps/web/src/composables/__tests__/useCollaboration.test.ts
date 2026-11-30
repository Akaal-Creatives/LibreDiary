import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSyncStore } from '@/stores/sync';
import { ref, nextTick, defineComponent, h } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';

// Mock instances to track calls
const mockProviderDestroy = vi.fn();
const mockDocDestroy = vi.fn();
let mockProviderCallArgs: unknown[] = [];

// Mock HocuspocusProvider as a class
vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: vi.fn().mockImplementation(function (
    this: { destroy: () => void },
    options: unknown
  ) {
    mockProviderCallArgs.push(options);
    this.destroy = mockProviderDestroy;
    return this;
  }),
}));

// Mock Yjs Doc as a class
vi.mock('yjs', () => ({
  Doc: vi.fn().mockImplementation(function (this: { destroy: () => void }) {
    this.destroy = mockDocDestroy;
    return this;
  }),
}));

// Mock fetch for WS token endpoint
const mockFetch = vi.fn().mockResolvedValue({
  ok: true,
  json: () =>
    Promise.resolve({
      success: true,
      data: {
        token: 'mock-ws-token',
        expiresIn: 300000,
      },
    }),
});
vi.stubGlobal('fetch', mockFetch);

// Set VITE_API_URL so getWebSocketUrl can construct a valid URL
// (happy-dom 20.8.9+ validates URL strictly)
vi.stubEnv('VITE_API_URL', 'http://localhost:3000');

import { HocuspocusProvider } from '@hocuspocus/provider';
import { useCollaboration, clearWsTokenCache, SessionExpiredError } from '../useCollaboration';

// Helper to run composable in component context
function withSetup<T>(composableFn: () => T): { result: T; unmount: () => void } {
  let result!: T;

  const TestComponent = defineComponent({
    setup() {
      result = composableFn();
      return () => h('div');
    },
  });

  const wrapper = mount(TestComponent);

  return {
    result,
    unmount: () => wrapper.unmount(),
  };
}

describe('useCollaboration', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mockProviderCallArgs = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ===========================================
  // REACTIVITY TESTS
  // These tests verify the composable reacts to reactive inputs
  // ===========================================

  describe('Reactive Document Name', () => {
    it('should not connect when documentName is null', async () => {
      const docName = ref<string | null>(null);

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => docName.value,
          enabled: () => true,
        })
      );

      await nextTick();
      await flushPromises();

      // Should not have created a provider since documentName is null
      expect(HocuspocusProvider).not.toHaveBeenCalled();

      unmount();
    });

    it('should not connect when documentName is empty string', async () => {
      const docName = ref<string | null>('');

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => docName.value,
          enabled: () => true,
        })
      );

      await nextTick();
      await flushPromises();

      // Should not have created a provider since documentName is empty
      expect(HocuspocusProvider).not.toHaveBeenCalled();

      unmount();
    });

    it('should connect when documentName becomes valid', async () => {
      const docName = ref<string | null>(null);

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => docName.value,
          enabled: () => true,
        })
      );

      await nextTick();
      await flushPromises();
      expect(HocuspocusProvider).not.toHaveBeenCalled();

      // Set a valid document name
      docName.value = 'org-123/page-456';
      await nextTick();
      await flushPromises();

      // Should have created a provider now
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      expect(mockProviderCallArgs[0]).toMatchObject({
        name: 'org-123/page-456',
      });

      unmount();
    });

    it('should reconnect when documentName changes', async () => {
      const docName = ref<string | null>('org-1/page-1');

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => docName.value,
          enabled: () => true,
        })
      );

      await nextTick();
      await flushPromises();
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      expect(mockProviderCallArgs[0]).toMatchObject({
        name: 'org-1/page-1',
      });

      // Change document name
      docName.value = 'org-2/page-2';
      await nextTick();
      await flushPromises();

      // Should have destroyed old provider and created new one
      expect(mockProviderDestroy).toHaveBeenCalled();
      expect(HocuspocusProvider).toHaveBeenCalledTimes(2);
      expect(mockProviderCallArgs[1]).toMatchObject({
        name: 'org-2/page-2',
      });

      unmount();
    });

    it('should disconnect when documentName becomes null', async () => {
      const docName = ref<string | null>('org-123/page-456');

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => docName.value,
          enabled: () => true,
        })
      );

      await nextTick();
      await flushPromises();
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);

      // Set document name to null
      docName.value = null;
      await nextTick();
      await flushPromises();

      // Should have destroyed the provider
      expect(mockProviderDestroy).toHaveBeenCalled();

      unmount();
    });
  });

  // ===========================================
  // ENABLED STATE TESTS
  // These tests verify enabled state works correctly
  // ===========================================

  describe('Enabled State', () => {
    it('should not connect when enabled is false', async () => {
      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => 'org-123/page-456',
          enabled: () => false,
        })
      );

      await nextTick();
      await flushPromises();

      expect(HocuspocusProvider).not.toHaveBeenCalled();

      unmount();
    });

    it('should connect when enabled becomes true', async () => {
      const enabled = ref(false);

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => 'org-123/page-456',
          enabled: () => enabled.value,
        })
      );

      await nextTick();
      await flushPromises();
      expect(HocuspocusProvider).not.toHaveBeenCalled();

      // Enable collaboration
      enabled.value = true;
      await nextTick();
      await flushPromises();

      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);

      unmount();
    });

    it('should disconnect when enabled becomes false', async () => {
      const enabled = ref(true);

      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => 'org-123/page-456',
          enabled: () => enabled.value,
        })
      );

      await nextTick();
      await flushPromises();
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);

      // Disable collaboration
      enabled.value = false;
      await nextTick();
      await flushPromises();

      expect(mockProviderDestroy).toHaveBeenCalled();

      unmount();
    });
  });

  // ===========================================
  // STATIC VALUES TESTS
  // These tests verify static values still work
  // ===========================================

  describe('Static Values', () => {
    it('should accept static string for documentName', async () => {
      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      await nextTick();
      await flushPromises();

      expect(mockProviderCallArgs[0]).toMatchObject({
        name: 'org-123/page-456',
      });

      unmount();
    });

    it('should accept static boolean for enabled', async () => {
      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      await nextTick();
      await flushPromises();

      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);

      unmount();
    });
  });

  // ===========================================
  // URL CONSTRUCTION TESTS
  // These tests verify WebSocket URLs are constructed correctly
  // ===========================================

  describe('WebSocket URL Construction', () => {
    it('should construct correct WebSocket URL with documentName', async () => {
      const { unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      await nextTick();
      await flushPromises();

      const options = mockProviderCallArgs[0] as { url: string };
      expect(options.url).toContain('/collaboration/org-123/page-456');

      unmount();
    });
  });

  // ===========================================
  // STATE EXPOSURE TESTS
  // These tests verify returned state is correct
  // ===========================================

  describe('Returned State', () => {
    it('should return connection state refs', () => {
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      expect(result).toHaveProperty('isConnected');
      expect(result).toHaveProperty('isSynced');
      expect(result).toHaveProperty('isConnecting');
      expect(result).toHaveProperty('connectionError');
      expect(result).toHaveProperty('connectedUsers');

      unmount();
    });

    it('should return ydoc and provider refs', () => {
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      expect(result).toHaveProperty('ydoc');
      expect(result).toHaveProperty('provider');

      unmount();
    });

    it('should return connect and disconnect methods', () => {
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      expect(result).toHaveProperty('connect');
      expect(result).toHaveProperty('disconnect');
      expect(typeof result.connect).toBe('function');
      expect(typeof result.disconnect).toBe('function');

      unmount();
    });
  });

  // ===========================================
  // DISCONNECT METHOD TESTS
  // ===========================================

  describe('Disconnect Method', () => {
    it('should cleanup provider and document when disconnect is called', async () => {
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      await nextTick();
      await flushPromises();

      result.disconnect();

      expect(mockProviderDestroy).toHaveBeenCalled();
      expect(mockDocDestroy).toHaveBeenCalled();

      unmount();
    });
  });
  describe('Sync status', () => {
    it('reports the page connection and unconfirmed edits to the header status', async () => {
      const { result, unmount } = withSetup(() =>
        useCollaboration({ documentName: 'org-123/page-456', enabled: true })
      );
      await nextTick();
      await flushPromises();
      const options = mockProviderCallArgs[0] as {
        onStatus: (e: { status: string }) => void;
        onUnsyncedChanges: (e: { number: number }) => void;
      };
      const sync = useSyncStore();

      options.onStatus({ status: 'disconnected' });
      options.onUnsyncedChanges({ number: 2 });
      expect(sync.docs.get('org-123/page-456')).toEqual({
        status: 'disconnected',
        unsynced: true,
      });
      expect(sync.headerState).toBe('offline');

      options.onStatus({ status: 'connected' });
      options.onUnsyncedChanges({ number: 0 });
      expect(sync.docs.get('org-123/page-456')).toEqual({ status: 'connected', unsynced: false });

      result.disconnect();
      expect(sync.docs.has('org-123/page-456')).toBe(false);
      unmount();
    });
  });

  describe('Local copy (offline)', () => {
    it('loads the local copy before the provider connects', async () => {
      let finishLoad!: () => void;
      const openLocal = vi.fn(
        () =>
          new Promise<null>((resolve) => {
            finishLoad = () => resolve(null);
          })
      );

      const { result, unmount } = withSetup(() =>
        useCollaboration({ documentName: () => 'org-1/page-1', openLocal })
      );
      await flushPromises();

      expect(openLocal).toHaveBeenCalledWith(result.ydoc.value, 'org-1/page-1');
      expect(result.isLocalLoaded.value).toBe(false);
      expect(HocuspocusProvider).not.toHaveBeenCalled();

      finishLoad();
      await flushPromises();
      expect(result.isLocalLoaded.value).toBe(true);
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('does not attach to a page the user left while the local copy loaded', async () => {
      const docName = ref('org-1/page-1');
      const persistence = { destroy: vi.fn().mockResolvedValue(undefined), stop: vi.fn() };
      let finishFirst!: () => void;
      const openLocal = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishFirst = () => resolve(persistence);
            })
        )
        .mockResolvedValue(null);

      const { unmount } = withSetup(() =>
        useCollaboration({ documentName: () => docName.value, openLocal })
      );
      await flushPromises();
      docName.value = 'org-1/page-2';
      await nextTick();
      await flushPromises();
      finishFirst();
      await flushPromises();

      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      expect(mockProviderCallArgs[0]).toMatchObject({ name: 'org-1/page-2' });
      expect(persistence.destroy).toHaveBeenCalled();
      unmount();
    });

    it('connects without a local copy when it fails to load', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const openLocal = vi.fn().mockRejectedValue(new Error('quota'));

      const { result, unmount } = withSetup(() =>
        useCollaboration({ documentName: () => 'org-1/page-1', openLocal })
      );
      await flushPromises();

      expect(result.isLocalLoaded.value).toBe(true);
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalled();
      unmount();
    });

    it('saves and releases the local copy on disconnect', async () => {
      const persistence = { destroy: vi.fn().mockResolvedValue(undefined), stop: vi.fn() };
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          documentName: () => 'org-1/page-1',
          openLocal: vi.fn().mockResolvedValue(persistence),
        })
      );
      await flushPromises();

      result.disconnect();
      expect(persistence.destroy).toHaveBeenCalledTimes(1);
      expect(result.isLocalLoaded.value).toBe(false);
      unmount();
    });
  });

  describe('WS token on reconnect', () => {
    type TokenFn = () => Promise<string>;
    const tokenFn = () => (mockProviderCallArgs[0] as { token: TokenFn }).token;

    beforeEach(() => {
      clearWsTokenCache();
    });

    it('passes a function, so each (re)connect fetches a current token', async () => {
      const { unmount } = withSetup(() => useCollaboration({ documentName: () => 'org-1/page-1' }));
      await flushPromises();

      expect(typeof tokenFn()).toBe('function');
      await expect(tokenFn()()).resolves.toBe('mock-ws-token');
      unmount();
    });

    it('flags an expired session and fails the auth, keeping the doc', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) });
      const { result, unmount } = withSetup(() =>
        useCollaboration({ documentName: () => 'org-1/page-1' })
      );
      await flushPromises();
      const doc = result.ydoc.value;

      await expect(tokenFn()()).rejects.toBeInstanceOf(SessionExpiredError);
      expect(result.sessionExpired.value).toBe(true);
      expect(result.ydoc.value).toBe(doc);
      expect(mockDocDestroy).not.toHaveBeenCalled();
      unmount();
    });

    it('sends an empty token when offline, so the provider can retry later', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { result, unmount } = withSetup(() =>
        useCollaboration({ documentName: () => 'org-1/page-1' })
      );
      await flushPromises();

      await expect(tokenFn()()).resolves.toBe('');
      expect(result.sessionExpired.value).toBe(false);
      expect(warn).toHaveBeenCalled();
      unmount();
    });
  });
});
