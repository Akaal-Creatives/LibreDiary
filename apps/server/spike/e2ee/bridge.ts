/**
 * SPIKE (LD-19.1), never merged. The envelope bridge.
 *
 * outer doc: what Hocuspocus syncs and stores; one Y.Array "e2ee" of sealed entries.
 * inner doc: the editor document; exists only in the browser.
 *
 * inner update (not from the bridge) -> batch -> Y.mergeUpdates -> seal -> push to the array.
 * new array entry -> open -> Y.applyUpdate(inner, ..., BRIDGE_ORIGIN).
 * An entry is known by its salt and IV (random, 28 bytes), not by its array position.
 */
import * as Y from 'yjs';
import {
  EntryError,
  KIND_SNAPSHOT,
  KIND_UPDATE,
  type WorkspaceKey,
  openEntry,
  sealEntry,
} from './envelope.js';

export const ARRAY_NAME = 'e2ee';
export const BRIDGE_ORIGIN = Symbol('e2ee-bridge');

export interface CompactionPolicy {
  /** Compact when the array holds more entries than this. */
  maxEntries: number;
  /** Compact when the entries hold more bytes than this. */
  maxBytes: number;
}

export interface BridgeOptions {
  outer: Y.Doc;
  inner: Y.Doc;
  /** null: locked (no key). The bridge reads nothing and writes nothing. */
  key: WorkspaceKey | null;
  batchMs?: number;
  compaction?: CompactionPolicy | null;
  onUndecryptable?: (entryId: string, error: Error) => void;
  /** Test hook: runs after compaction captured the state, before it writes. */
  afterCapture?: () => void | Promise<void>;
}

export function entryId(entry: Uint8Array): string {
  return Buffer.from(entry.subarray(2, 30)).toString('hex');
}

export class LockedError extends Error {}

export class EnvelopeBridge {
  readonly outer: Y.Doc;
  readonly inner: Y.Doc;
  readonly array: Y.Array<Uint8Array>;
  readonly applied = new Set<string>();
  readonly undecryptable = new Set<string>();
  readonly stats = { sealed: 0, opened: 0, compactions: 0, localWhileLocked: 0 };

  private readonly key: WorkspaceKey | null;
  private readonly batchMs: number;
  private readonly compaction: CompactionPolicy | null;
  private readonly onUndecryptable: (entryId: string, error: Error) => void;
  private readonly afterCapture: () => void | Promise<void>;
  private pending: Uint8Array[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Serialises all async work, so entries apply in array order and writes do not interleave. */
  private chain: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor(options: BridgeOptions) {
    this.outer = options.outer;
    this.inner = options.inner;
    this.key = options.key;
    this.batchMs = options.batchMs ?? 300;
    this.compaction = options.compaction ?? null;
    this.onUndecryptable = options.onUndecryptable ?? (() => undefined);
    this.afterCapture = options.afterCapture ?? (() => undefined);
    this.array = this.outer.getArray<Uint8Array>(ARRAY_NAME);

    this.array.observe(this.onOuter);
    this.inner.on('update', this.onInner);
    this.enqueueEntries(this.array.toArray());
  }

  get locked(): boolean {
    return this.key === null;
  }

  private onOuter = (event: Y.YArrayEvent<Uint8Array>): void => {
    const added: Uint8Array[] = [];
    for (const item of event.changes.added) {
      for (const value of item.content.getContent() as unknown[]) {
        if (!(value instanceof Uint8Array)) {
          throw new Error('outer array holds a value that is not bytes');
        }
        added.push(value);
      }
    }
    this.enqueueEntries(added);
  };

  private enqueueEntries(entries: Uint8Array[]): void {
    const fresh = entries.filter((entry) => !this.applied.has(entryId(entry)));
    if (fresh.length === 0 || this.key === null) return;
    const key = this.key;
    this.run(async () => {
      for (const entry of fresh) {
        const id = entryId(entry);
        if (this.applied.has(id) || this.undecryptable.has(id)) continue;
        try {
          const update = await openEntry(key, entry);
          Y.applyUpdate(this.inner, update, BRIDGE_ORIGIN);
          this.applied.add(id);
          this.stats.opened += 1;
        } catch (error) {
          if (!(error instanceof EntryError)) throw error;
          this.undecryptable.add(id);
          this.onUndecryptable(id, error);
        }
      }
    });
  }

  private onInner = (update: Uint8Array, origin: unknown): void => {
    if (origin === BRIDGE_ORIGIN) return;
    if (this.key === null) {
      // A locked client must never write. The UI keeps the editor read-only; this is the backstop.
      this.stats.localWhileLocked += 1;
      return;
    }
    this.pending.push(update);
    if (this.timer === null && this.batchMs > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.batchMs);
    }
  };

  private run(task: () => Promise<void>): Promise<void> {
    const next = this.chain.then(task);
    this.chain = next.catch((error: unknown) => {
      // Programmer error inside the bridge: surface it loudly, keep later tasks running.
      console.error('[e2ee-bridge]', error);
    });
    return next;
  }

  /** Seals the pending local updates now. Resolves when the entry is in the outer doc. */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.run(async () => {
      if (this.destroyed || this.pending.length === 0) return;
      if (this.key === null) throw new LockedError('locked: nothing may be written');
      const merged = Y.mergeUpdates(this.pending);
      this.pending = [];
      const entry = await sealEntry(this.key, KIND_UPDATE, merged);
      this.applied.add(entryId(entry));
      this.outer.transact(() => this.array.push([entry]), BRIDGE_ORIGIN);
      this.stats.sealed += 1;
      if (this.shouldCompact()) await this.compactNow();
    });
  }

  /** Waits for all queued decrypt/apply and write work. */
  idle(): Promise<void> {
    return this.chain;
  }

  byteSize(): number {
    return this.array.toArray().reduce((sum, entry) => sum + entry.length, 0);
  }

  private shouldCompact(): boolean {
    if (this.compaction === null) return false;
    return (
      this.array.length > this.compaction.maxEntries || this.byteSize() > this.compaction.maxBytes
    );
  }

  compact(): Promise<void> {
    return this.run(() => this.compactNow());
  }

  /**
   * One snapshot entry replaces the entries whose effect it holds. Only entries this client
   * applied BEFORE the state was captured are removed; an entry it could not read stays.
   */
  private async compactNow(): Promise<void> {
    if (this.key === null) throw new LockedError('locked: nothing may be written');
    // Local updates not yet sealed are in the captured state, so drop them from pending.
    this.pending = [];
    const covered = new Set(this.applied);
    const state = Y.encodeStateAsUpdate(this.inner);
    await this.afterCapture();
    const snapshot = await sealEntry(this.key, KIND_SNAPSHOT, state);
    const snapshotId = entryId(snapshot);
    this.applied.add(snapshotId);
    this.outer.transact(() => {
      const entries = this.array.toArray();
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const id = entryId(entries[index]!);
        if (covered.has(id)) this.array.delete(index, 1);
      }
      this.array.push([snapshot]);
    }, BRIDGE_ORIGIN);
    this.stats.compactions += 1;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.array.unobserve(this.onOuter);
    this.inner.off('update', this.onInner);
  }
}
