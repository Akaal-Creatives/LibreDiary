/**
 * In-memory Web Locks (happy-dom has none). One instance is one lock table:
 * stub it as navigator.locks, and every module registry ("tab") shares it.
 * Requests are granted in order, asynchronously, as in a browser.
 */

// Taken before a test fakes the timers.
const realSetTimeout = globalThis.setTimeout;

type Mode = 'shared' | 'exclusive';

interface Waiting {
  mode: Mode;
  grant: () => void;
}

interface Entry {
  held: Mode[];
  queue: Waiting[];
}

export interface FakeLocks {
  locks: LockManager;
  /** The modes of the locks held on `name` now. */
  held(name: string): Mode[];
}

export function createWebLocks(): FakeLocks {
  const table = new Map<string, Entry>();

  function entryFor(name: string): Entry {
    let entry = table.get(name);
    if (!entry) {
      entry = { held: [], queue: [] };
      table.set(name, entry);
    }
    return entry;
  }

  function compatible(entry: Entry, mode: Mode): boolean {
    return mode === 'shared' ? !entry.held.includes('exclusive') : entry.held.length === 0;
  }

  function pump(entry: Entry): void {
    while (entry.queue[0] && compatible(entry, entry.queue[0].mode)) {
      const next = entry.queue.shift()!;
      entry.held.push(next.mode);
      next.grant();
    }
  }

  async function request<T>(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => T | PromiseLike<T>
  ): Promise<T> {
    if (typeof callback !== 'function' || options.signal || options.steal) {
      throw new Error('The Web Locks fake supports (name, {mode, ifAvailable}, callback) only');
    }
    const mode: Mode = options.mode ?? 'exclusive';
    const entry = entryFor(name);
    if (options.ifAvailable && (entry.queue.length > 0 || !compatible(entry, mode))) {
      await Promise.resolve();
      return callback(null);
    }
    await new Promise<void>((grant) => {
      entry.queue.push({ mode, grant });
      pump(entry);
    });
    try {
      return await callback({ name, mode });
    } finally {
      // A browser releases in a later task, not at once: code that does not
      // wait for request() to settle must still find the lock held.
      await new Promise((resolve) => realSetTimeout(resolve, 0));
      entry.held.splice(entry.held.indexOf(mode), 1);
      pump(entry);
    }
  }

  return {
    locks: { request } as unknown as LockManager,
    held: (name) => [...(table.get(name)?.held ?? [])],
  };
}
