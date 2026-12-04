import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { SYNCED_FLASH_MS, useSyncStore } from '../sync';
import { useDatabasesStore } from '../databases';
import { useUploadsStore } from '../uploads';
import { usePagesStore } from '../pages';
import type { UploadOutboxEntry } from '@/services/upload-offline';

function queuedImage(id: string): UploadOutboxEntry {
  return {
    id,
    orgId: 'org-1',
    pageId: null,
    name: 'a.png',
    type: 'image/png',
    data: new Uint8Array([1]),
    encrypted: false,
    queuedAt: '2026-12-01T00:00:00.000Z',
  };
}

describe('sync store: header status', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    // Page states live in a module-level map: clear them between tests
    useSyncStore().reset();
    vi.useRealTimers();
  });

  it('is hidden when nothing waits and nothing happened', () => {
    expect(useSyncStore().headerState).toBe('idle');
    expect(useSyncStore().headerMessage).toBe('');
  });

  it('counts queued database changes, queued images and pages with unconfirmed edits', () => {
    const sync = useSyncStore();
    useDatabasesStore().totalPending = 2;
    useUploadsStore().entries = [queuedImage('i1')];
    sync.setDocState('org-1/page-1', { status: 'connected', unsynced: true });
    sync.setDocState('org-1/page-2', { status: 'connected', unsynced: false });

    expect(sync.pendingCount).toBe(4);
    expect(sync.headerState).toBe('syncing');
    expect(sync.headerMessage).toBe('Syncing 4 changes');
  });

  it('counts queued page title and icon changes', () => {
    const sync = useSyncStore();
    sync.setOnline(false);
    usePagesStore().pendingPagePatches = 2;
    expect(sync.pendingCount).toBe(2);
    expect(sync.headerMessage).toBe('Offline: 2 changes waiting');
  });

  it('shows the pending count while offline, then "synced" after reconnect', async () => {
    const sync = useSyncStore();
    sync.setOnline(false);
    useDatabasesStore().totalPending = 3;

    expect(sync.headerState).toBe('offline');
    expect(sync.headerMessage).toBe('Offline: 3 changes waiting');

    sync.setOnline(true);
    await nextTick();
    expect(sync.headerState).toBe('syncing');

    useDatabasesStore().totalPending = 0;
    await nextTick();
    expect(sync.headerState).toBe('synced');
    expect(sync.headerMessage).toBe('Synced');

    vi.advanceTimersByTime(SYNCED_FLASH_MS);
    expect(sync.headerState).toBe('idle');
  });

  it('says "offline" without a count when nothing waits', () => {
    const sync = useSyncStore();
    sync.setOnline(false);
    expect(sync.headerMessage).toBe('Offline');
  });

  it('follows the browser online and offline events', () => {
    const sync = useSyncStore();
    window.dispatchEvent(new Event('offline'));
    expect(sync.headerState).toBe('offline');
    window.dispatchEvent(new Event('online'));
    expect(sync.headerState).toBe('idle');
  });

  it('is offline when an open page lost the server, even if the browser says online', () => {
    const sync = useSyncStore();
    sync.setDocState('org-1/page-1', { status: 'disconnected' });
    expect(sync.headerState).toBe('offline');

    sync.removeDoc('org-1/page-1');
    expect(sync.isOffline).toBe(false);
  });

  it('does not call a page that is still connecting offline', () => {
    const sync = useSyncStore();
    sync.setDocState('org-1/page-1', { status: 'connecting' });
    expect(sync.isOffline).toBe(false);
  });

  it('shows overwritten values once nothing waits', () => {
    const sync = useSyncStore();
    useDatabasesStore().totalConflicts = 1;
    expect(sync.headerState).toBe('conflict');
    expect(sync.headerMessage).toBe('1 overwritten value');

    useDatabasesStore().totalPending = 1;
    expect(sync.headerState).toBe('syncing');
  });

  it('puts a failed save above every other state', () => {
    const sync = useSyncStore();
    sync.setOnline(false);
    sync.startOperation('op-1');
    sync.markError('op-1', 'Failed');
    expect(sync.headerState).toBe('error');
  });

  it('does not flash "synced" on first load with an empty queue', async () => {
    const sync = useSyncStore();
    await nextTick();
    expect(sync.headerState).toBe('idle');
  });
});
