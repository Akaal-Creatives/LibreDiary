// The 30 second rule: a device that is still disconnected after 30 seconds stops its provider,
// so that every later attach passes the check. A shorter gap needs nothing. Timers are faked,
// and the local records are stand-ins: the records have their own tests.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import * as Y from 'yjs';
import type { Organization, User } from '@librediary/shared';
import { useAuthStore } from '@/stores/auth';

const records = vi.hoisted(() => ({
  readGap: vi.fn(),
  writeGap: vi.fn(),
  clearGap: vi.fn(),
  writeBase: vi.fn(),
  readHeldOffline: vi.fn(),
  writeHeldOffline: vi.fn(),
  removeHeldOffline: vi.fn(),
}));
vi.mock('@/services/offline-base', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ...records,
}));
const gate = vi.hoisted(() => ({ runGate: vi.fn() }));
vi.mock('@/services/offline-gate', () => gate);
vi.mock('@/services/pages.service', () => ({ pagesService: {} }));
vi.mock('@/services/server-sync', () => ({ readServerState: vi.fn() }));
vi.mock('../useWorkspaceCipher', async (original) => ({
  ...(await (await import('@/test/cipher-mocks')).cipherMocks(original, () => ({ kind: 'plain' }))),
  workspaceCipher: vi.fn().mockResolvedValue(null),
}));

import {
  BASE_DELAY_MS,
  RETRY_MS,
  useOfflineMerge,
  type OfflineMergeDeps,
} from '../useOfflineMerge';
import { GAP_LIMIT_MS } from '@/services/offline-base';

function setUp(over: Partial<OfflineMergeDeps> = {}) {
  const live = { doc: new Y.Doc() as Y.Doc | null };
  const state = { connected: false, synced: true, unsynced: 0, editor: null as object | null };
  const deps: OfflineMergeDeps = {
    pageId: () => 'page-1',
    lineage: () => 'line-a',
    ydoc: () => live.doc,
    editor: () => state.editor as never,
    canEdit: () => true,
    isConnected: () => state.connected,
    isSynced: () => state.synced,
    unsyncedChanges: () => state.unsynced,
    hold: vi.fn(),
    retry: vi.fn(),
    close: vi.fn(),
    sessionExpired: vi.fn(),
    open: vi.fn(),
    ...over,
  };
  return { deps, live, state, merge: useOfflineMerge(deps) };
}

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  const auth = useAuthStore();
  auth.user = { id: 'user-1' } as User;
  auth.organizations = [{ id: 'org-1', isEncrypted: false } as Organization];
  auth.currentOrganizationId = 'org-1';
  for (const mock of Object.values(records)) mock.mockReset().mockResolvedValue(null);
  gate.runGate.mockReset().mockResolvedValue({ kind: 'attach', reason: 'no-edits' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a connection that is lost', () => {
  it('stops the provider after 30 seconds without a connection, and asks again later', async () => {
    const { merge, deps } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(records.writeGap).toHaveBeenCalledWith(
      expect.objectContaining({ pageId: 'page-1', lineage: 'line-a' }),
      expect.objectContaining({ edited: false })
    );

    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS - 1);
    expect(deps.hold).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.hold).toHaveBeenCalledOnce();

    // Held: the check runs again when the network is back, and every few seconds
    window.dispatchEvent(new Event('online'));
    expect(deps.retry).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(deps.retry).toHaveBeenCalledTimes(2);
    merge.reset();
  });

  it('does nothing when the connection is back within 30 seconds, and forgets the gap', async () => {
    const { merge, deps, state } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS - 1_000);
    state.connected = true;
    merge.connected();
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS * 2);

    expect(deps.hold).not.toHaveBeenCalled();
    expect(records.clearGap).toHaveBeenCalledOnce();
    merge.reset();
  });

  it('stops the count of 30 seconds when the provider connects', async () => {
    // The flag of the connection is left false: only the call stops the count
    const { merge, deps } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(1_000);
    merge.connected();
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS * 2);
    expect(deps.hold).not.toHaveBeenCalled();
    merge.reset();
  });

  it('does not stop a provider that is connected when the 30 seconds end', async () => {
    // No call says so: only the state of the provider does
    const { merge, deps, state } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(1_000);
    state.connected = true;
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS * 2);
    expect(deps.hold).not.toHaveBeenCalled();
    merge.reset();
  });

  it('keeps the first loss of the connection, also after a reload', async () => {
    records.readGap.mockResolvedValue({ since: 1_000, edited: true });
    const { merge } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(records.writeGap).not.toHaveBeenCalled();
    merge.reset();
  });

  it('notes the first edit made while disconnected', async () => {
    const { merge, live } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(0);
    live.doc!.getText('t').insert(0, 'typed offline');
    expect(records.writeGap).toHaveBeenLastCalledWith(expect.anything(), {
      since: expect.any(Number),
      edited: true,
    });
    merge.reset();
  });

  it('counts the 30 seconds from the attach that the check allowed', async () => {
    const { merge, deps, live } = setUp();
    expect(await merge.gate({ doc: live.doc!, lineage: 'line-a' })).toBe(true);
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS);
    expect(deps.hold).toHaveBeenCalledOnce();
    // The next attach starts a new count: it does not hold at once
    expect(await merge.gate({ doc: live.doc!, lineage: 'line-a' })).toBe(true);
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS - 1);
    expect(deps.hold).toHaveBeenCalledOnce();
    merge.reset();
  });

  it('holds at once an edit made after the attach when the gap is already long', async () => {
    records.readGap.mockResolvedValue({ since: Date.now() - GAP_LIMIT_MS * 100, edited: false });
    const { merge, deps, live } = setUp();
    expect(await merge.gate({ doc: live.doc!, lineage: 'line-a' })).toBe(true);
    expect(deps.hold).not.toHaveBeenCalled();
    live.doc!.getText('t').insert(0, 'typed after hours offline');
    expect(deps.hold).toHaveBeenCalledOnce();
    live.doc!.getText('t').insert(0, 'more');
    expect(deps.hold).toHaveBeenCalledOnce();
    merge.reset();
  });

  it('does not hold an edit made in a short gap', async () => {
    records.readGap.mockResolvedValue({ since: Date.now(), edited: false });
    const { merge, deps, live } = setUp();
    expect(await merge.gate({ doc: live.doc!, lineage: 'line-a' })).toBe(true);
    live.doc!.getText('t').insert(0, 'typed');
    expect(deps.hold).not.toHaveBeenCalled();
    merge.reset();
  });

  it('is inert for a page that is not live', async () => {
    const { merge, deps } = setUp({ lineage: () => null });
    merge.disconnected();
    merge.maybeKeepBase();
    merge.synced();
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS * 2);
    expect(records.writeGap).not.toHaveBeenCalled();
    expect(records.writeBase).not.toHaveBeenCalled();
    expect(deps.hold).not.toHaveBeenCalled();
    expect(gate.runGate).not.toHaveBeenCalled();
  });
});

describe('the check waits for what it needs', () => {
  it('asks again when the editor is there', async () => {
    gate.runGate.mockResolvedValue({ kind: 'wait', reason: 'no-editor' });
    const { merge, deps, live } = setUp();
    live.doc!.getText('t').insert(0, 'x');
    expect(await merge.gate({ doc: live.doc!, lineage: 'line-a' })).toBe(false);
    expect(merge.waiting.value).toBe(true);
    merge.editorReady();
    expect(deps.retry).toHaveBeenCalledOnce();
    merge.reset();
    expect(merge.waiting.value).toBe(false);
  });

  it('notes the gap when it first finds that the server cannot be read', async () => {
    gate.runGate.mockResolvedValue({ kind: 'wait', reason: 'offline' });
    const { merge, live } = setUp();
    live.doc!.getText('t').insert(0, 'x');
    await merge.gate({ doc: live.doc!, lineage: 'line-a' });
    expect(records.writeGap).toHaveBeenCalledOnce();
    merge.reset();
  });
});

describe('the base of the next offline edits', () => {
  it('is kept after the delay, when the page is in sync with nothing waiting', async () => {
    const { merge } = setUp();
    merge.maybeKeepBase();
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS - 1);
    expect(records.writeBase).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(records.writeBase).toHaveBeenCalledOnce();
    expect(records.writeBase.mock.calls[0]![2]).toBe(true);
  });

  it('is not kept while changes wait to be sent, or before the first sync', async () => {
    const waiting = setUp();
    waiting.state.unsynced = 1;
    waiting.merge.maybeKeepBase();
    const early = setUp();
    early.state.synced = false;
    early.merge.maybeKeepBase();
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS * 3);
    expect(records.writeBase).not.toHaveBeenCalled();
  });

  it('is not kept when a change came during the delay, and the timer restarts', async () => {
    const { merge, state } = setUp();
    merge.maybeKeepBase();
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS - 10);
    state.unsynced = 1;
    await vi.advanceTimersByTimeAsync(10);
    expect(records.writeBase).not.toHaveBeenCalled();
  });

  it('is not kept when the sync was lost during the delay', async () => {
    const { merge, state } = setUp();
    merge.maybeKeepBase();
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS - 10);
    state.synced = false;
    await vi.advanceTimersByTimeAsync(10);
    expect(records.writeBase).not.toHaveBeenCalled();
  });

  it('is not kept for a page that was left during the delay', async () => {
    const page = { id: 'page-1' };
    const { merge } = setUp({ pageId: () => page.id });
    merge.maybeKeepBase();
    page.id = 'page-2';
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS * 2);
    expect(records.writeBase).not.toHaveBeenCalled();
  });

  it('is not kept after the page is reset', async () => {
    const { merge } = setUp();
    merge.maybeKeepBase();
    merge.reset();
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS * 2);
    expect(records.writeBase).not.toHaveBeenCalled();
  });

  it('is not kept while the provider is on hold', async () => {
    const { merge } = setUp();
    merge.disconnected();
    await vi.advanceTimersByTimeAsync(GAP_LIMIT_MS);
    merge.maybeKeepBase();
    await vi.advanceTimersByTimeAsync(BASE_DELAY_MS * 2);
    expect(records.writeBase).not.toHaveBeenCalled();
    merge.reset();
  });
});
