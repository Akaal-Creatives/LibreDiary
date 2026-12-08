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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
        name: 'org-123/page-456/L1',
      });

      unmount();
    });

    it('should reconnect when documentName changes', async () => {
      const docName = ref<string | null>('org-1/page-1');

      const { unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => docName.value,
          enabled: () => true,
        })
      );

      await nextTick();
      await flushPromises();
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      expect(mockProviderCallArgs[0]).toMatchObject({
        name: 'org-1/page-1/L1',
      });

      // Change document name
      docName.value = 'org-2/page-2';
      await nextTick();
      await flushPromises();

      // Should have destroyed old provider and created new one
      expect(mockProviderDestroy).toHaveBeenCalled();
      expect(HocuspocusProvider).toHaveBeenCalledTimes(2);
      expect(mockProviderCallArgs[1]).toMatchObject({
        name: 'org-2/page-2/L1',
      });

      unmount();
    });

    it('should disconnect when documentName becomes null', async () => {
      const docName = ref<string | null>('org-123/page-456');

      const { unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
          documentName: 'org-123/page-456',
          enabled: true,
        })
      );

      await nextTick();
      await flushPromises();

      expect(mockProviderCallArgs[0]).toMatchObject({
        name: 'org-123/page-456/L1',
      });

      unmount();
    });

    it('should accept static boolean for enabled', async () => {
      const { unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
          syncLineage: () => 'L1',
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
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: 'org-123/page-456',
          enabled: true,
        })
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
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => 'org-1/page-1',
          openLocal,
        })
      );
      await flushPromises();

      // The copy belongs to the history of the page
      expect(openLocal).toHaveBeenCalledWith(result.ydoc.value, 'org-1/page-1/L1');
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
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => docName.value,
          openLocal,
        })
      );
      await flushPromises();
      docName.value = 'org-1/page-2';
      await nextTick();
      await flushPromises();
      finishFirst();
      await flushPromises();

      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      expect(mockProviderCallArgs[0]).toMatchObject({ name: 'org-1/page-2/L1' });
      expect(persistence.destroy).toHaveBeenCalled();
      unmount();
    });

    it('connects without a local copy when it fails to load', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const openLocal = vi.fn().mockRejectedValue(new Error('quota'));

      const { result, unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => 'org-1/page-1',
          openLocal,
        })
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
          syncLineage: () => 'L1',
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
      const { unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => 'org-1/page-1',
        })
      );
      await flushPromises();

      expect(typeof tokenFn()).toBe('function');
      await expect(tokenFn()()).resolves.toBe('mock-ws-token');
      unmount();
    });

    it('flags an expired session and fails the auth, keeping the doc', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) });
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => 'org-1/page-1',
        })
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
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => 'org-1/page-1',
        })
      );
      await flushPromises();

      await expect(tokenFn()()).resolves.toBe('');
      expect(result.sessionExpired.value).toBe(false);
      expect(warn).toHaveBeenCalled();
      unmount();
    });
  });

  describe('read-only scope', () => {
    it('follows the scope the server grants, and resets on disconnect', async () => {
      const { result, unmount } = withSetup(() =>
        useCollaboration({
          syncLineage: () => 'L1',
          documentName: () => 'org-1/page-1',
        })
      );
      await flushPromises();
      const { onAuthenticated } = mockProviderCallArgs.at(-1) as {
        onAuthenticated: (data: { scope: string }) => void;
      };
      expect(result.isReadOnly.value).toBe(false);

      onAuthenticated({ scope: 'readonly' });
      expect(result.isReadOnly.value).toBe(true);
      onAuthenticated({ scope: 'read-write' });
      expect(result.isReadOnly.value).toBe(false);
      onAuthenticated({ scope: 'readonly' });
      result.disconnect();
      expect(result.isReadOnly.value).toBe(false);

      unmount();
    });
  });

  describe('sync gate', () => {
    type Options = {
      name: string;
      url: string;
      onAuthenticationFailed: (data: { reason: string }) => void;
      onClose: (data: { event: { code: number; reason: string } }) => void;
    };
    const lastOptions = () => mockProviderCallArgs.at(-1) as Options;

    function open(
      extra: Partial<Parameters<typeof useCollaboration>[0]> = {},
      lineage = ref<string | null>(null)
    ) {
      const openLocal = vi.fn().mockResolvedValue(null);
      const setup = withSetup(() =>
        useCollaboration({
          documentName: () => 'org-1/page-1',
          syncLineage: () => lineage.value,
          openLocal,
          ...extra,
        })
      );
      return { ...setup, lineage, openLocal };
    }

    describe('the gate before the provider', () => {
      function pending() {
        let answer!: (open: boolean) => void;
        const gate = vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              answer = resolve;
            })
        );
        return { gate, answer: (open: boolean) => answer(open) };
      }

      it('attaches no provider until the gate says so, and asks with the document and the history', async () => {
        const { gate, answer } = pending();
        const { result, unmount } = open({ gate }, ref('L1'));
        await flushPromises();

        expect(gate).toHaveBeenCalledWith({
          doc: result.ydoc.value,
          docName: 'org-1/page-1',
          lineage: 'L1',
        });
        expect(HocuspocusProvider).not.toHaveBeenCalled();
        answer(true);
        await flushPromises();
        expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
        unmount();
      });

      it('holds the provider back when the gate says no, and when it throws, until it is asked again', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const gate = vi
          .fn<() => Promise<boolean>>()
          .mockResolvedValueOnce(false)
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValue(true);
        const { result, unmount } = open({ gate }, ref('L1'));
        await flushPromises();
        expect(HocuspocusProvider).not.toHaveBeenCalled();

        result.retryGate();
        await flushPromises();
        expect(HocuspocusProvider).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalled();

        result.retryGate();
        await flushPromises();
        expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
        unmount();
      });

      it('asks the gate again for every attach, also after the provider was put on hold', async () => {
        const gate = vi.fn().mockResolvedValue(true);
        const { result, unmount } = open({ gate }, ref('L1'));
        await flushPromises();
        expect(HocuspocusProvider).toHaveBeenCalledTimes(1);

        result.holdProvider();
        expect(mockProviderDestroy).toHaveBeenCalledOnce();
        expect(result.provider.value).toBeNull();
        result.retryGate();
        await flushPromises();
        expect(gate).toHaveBeenCalledTimes(2);
        expect(HocuspocusProvider).toHaveBeenCalledTimes(2);
        unmount();
      });

      it('does not ask again while the provider is attached', async () => {
        const gate = vi.fn().mockResolvedValue(true);
        const { result, unmount } = open({ gate }, ref('L1'));
        await flushPromises();
        result.retryGate();
        await flushPromises();
        expect(gate).toHaveBeenCalledTimes(1);
        unmount();
      });

      it('drops an answer for a document that was closed, or a history that changed, while it waited', async () => {
        const first = pending();
        const { result, lineage, unmount } = open({ gate: first.gate }, ref('L1'));
        await flushPromises();
        result.disconnect();
        first.answer(true);
        await flushPromises();
        expect(HocuspocusProvider).not.toHaveBeenCalled();
        unmount();

        const second = pending();
        const other = open({ gate: second.gate }, ref<string | null>('L1'));
        await flushPromises();
        other.lineage.value = null;
        await flushPromises();
        second.answer(true);
        await flushPromises();
        expect(HocuspocusProvider).not.toHaveBeenCalled();
        other.unmount();
        expect(lineage.value).toBe('L1');
      });

      it('drops the older of two answers', async () => {
        const answers: ((open: boolean) => void)[] = [];
        const gate = vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              answers.push(resolve);
            })
        );
        const { result, unmount } = open({ gate }, ref('L1'));
        await flushPromises();
        result.retryGate();
        await flushPromises();
        expect(answers).toHaveLength(2);
        answers[0]!(true);
        await flushPromises();
        expect(HocuspocusProvider).not.toHaveBeenCalled();
        answers[1]!(true);
        await flushPromises();
        expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
        unmount();
      });

      it('reports the changes that the server did not confirm', async () => {
        const onUnsyncedChanges = vi.fn();
        const { unmount } = open({ onUnsyncedChanges }, ref('L1'));
        await flushPromises();
        (
          lastOptions() as unknown as { onUnsyncedChanges: (data: { number: number }) => void }
        ).onUnsyncedChanges({ number: 2 });
        expect(onUnsyncedChanges).toHaveBeenCalledWith(2);
        unmount();
      });
    });

    it('opens a new provider when the same lineage returns', async () => {
      const { lineage, unmount } = open({}, ref('L1'));
      await flushPromises();
      lineage.value = null;
      await flushPromises();
      lineage.value = 'L1';
      await flushPromises();

      expect(HocuspocusProvider).toHaveBeenCalledTimes(2);

      unmount();
    });

    it('loads the local copy and creates no provider while the page may not sync', async () => {
      const { result, openLocal, unmount } = open();
      await flushPromises();

      expect(openLocal).toHaveBeenCalledOnce();
      expect(result.isLocalLoaded.value).toBe(true);
      expect(result.ydoc.value).not.toBeNull();
      expect(HocuspocusProvider).not.toHaveBeenCalled();

      unmount();
    });

    it('opens and closes the provider with the lineage, and keeps the doc of that history', async () => {
      const { result, lineage, openLocal, unmount } = open();
      await flushPromises();
      const before = result.ydoc.value;

      lineage.value = 'L2';
      await flushPromises();
      expect(lastOptions().name).toBe('org-1/page-1/L2');
      // The route of the socket has two parts
      expect(lastOptions().url).toMatch(/collaboration\/org-1\/page-1$/);
      // A page that became live gets a document of its own: the copy of before never meets it
      const doc = result.ydoc.value;
      expect(doc).not.toBe(before);
      expect(openLocal).toHaveBeenLastCalledWith(doc, 'org-1/page-1/L2');
      expect(lastOptions().document).toBe(doc);

      lineage.value = null;
      await flushPromises();
      expect(mockProviderDestroy).toHaveBeenCalledOnce();
      expect(result.provider.value).toBeNull();
      expect(result.ydoc.value).toBe(doc);
      expect(openLocal).toHaveBeenCalledTimes(2);

      unmount();
    });

    it('never attaches the provider to the document that holds the copy of before', async () => {
      const { result, lineage, openLocal, unmount } = open();
      await flushPromises();
      const old = result.ydoc.value;
      expect(openLocal).toHaveBeenLastCalledWith(old, 'org-1/page-1');

      lineage.value = 'L2';
      await flushPromises();

      expect(lastOptions().document).not.toBe(old);
      expect(HocuspocusProvider).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('opens the copy of the cached history, with no provider, while the page is not fetched', async () => {
      const { result, openLocal, unmount } = open({ localLineage: () => 'L9' });
      await flushPromises();

      expect(openLocal).toHaveBeenCalledOnce();
      expect(openLocal).toHaveBeenCalledWith(result.ydoc.value, 'org-1/page-1/L9');
      expect(HocuspocusProvider).not.toHaveBeenCalled();
      unmount();
    });

    it('opens the copy again for another lineage, not for the same one', async () => {
      const { lineage, openLocal, unmount } = open({}, ref('L1'));
      await flushPromises();
      lineage.value = 'L1';
      await flushPromises();
      expect(openLocal).toHaveBeenCalledTimes(1);

      lineage.value = 'L2';
      await flushPromises();
      expect(openLocal).toHaveBeenCalledTimes(2);
      unmount();
    });

    it.each(['page-not-synced', 'update-or-reload'])(
      'stops the provider on "%s" without a connection error',
      async (reason) => {
        const onAuthenticationFailed = vi.fn();
        const { result, unmount } = open({ onAuthenticationFailed }, ref('L1'));
        await flushPromises();

        lastOptions().onAuthenticationFailed({ reason });

        expect(mockProviderDestroy).toHaveBeenCalledOnce();
        expect(result.provider.value).toBeNull();
        expect(result.connectionError.value).toBeNull();
        expect(onAuthenticationFailed).toHaveBeenCalledWith(reason);

        unmount();
      }
    );

    it('reports a close by the server, and only that one', async () => {
      const onServerReset = vi.fn();
      const { unmount } = open({ onServerReset }, ref('L1'));
      await flushPromises();

      lastOptions().onClose({ event: { code: 1006, reason: '' } });
      expect(onServerReset).not.toHaveBeenCalled();
      lastOptions().onClose({ event: { code: 1000, reason: 'Reset Connection' } });
      expect(onServerReset).toHaveBeenCalledOnce();

      unmount();
    });
  });
});
