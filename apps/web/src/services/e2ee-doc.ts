/**
 * The bridge between the two documents of an encrypted page that syncs (content format 2).
 *
 * - The inner document is the real page. The editor, the canvas and the annotations use it. It
 *   exists only in this tab.
 * - The envelope document is what the provider syncs and the device keeps. It holds one array of
 *   sealed entries (see utils/sync-entry.ts in the shared package).
 *
 * An edit of the inner document waits for a short time, is sealed with the edits next to it, and
 * becomes one entry. An entry from elsewhere is opened and applied to the inner document. A
 * compaction replaces the entries by one entry with the whole state.
 *
 * No Vue and no key here: only the entry cipher.
 */
import * as Y from 'yjs';
import {
  ENTRY_KIND_SNAPSHOT,
  ENTRY_KIND_UPDATE,
  ENTRY_OVERHEAD_BYTES,
  ENVELOPE_ARRAY,
  readEntryKind,
} from '@librediary/shared/utils';
import { sameBytes } from '@/utils/bytes';
import { UnreadableEntryError, type EntryCipher } from './entry-cipher';

export interface BridgeSettings {
  /** An edit is sealed after this time without another edit. */
  batchMs: number;
  /** An edit waits no longer than this, also while the member types on. */
  maxWaitMs: number;
  /** The wait before a failed seal or open is tried again. */
  retryMs: number;
  /** Compact when more entries than this could be replaced. */
  compactEntries: number;
  /** Compact when these entries are larger than the last snapshot, times this. */
  compactGrowth: number;
  /** A smaller snapshot counts as this size: a short page would else compact all the time. */
  compactMinBytes: number;
  /** A compaction waits for a random time up to this, so that clients do not all do it. */
  compactMaxDelayMs: number;
}

export const BRIDGE_DEFAULTS: Readonly<BridgeSettings> = {
  batchMs: 300,
  maxWaitMs: 1_000,
  retryMs: 5_000,
  compactEntries: 500,
  compactGrowth: 2,
  compactMinBytes: 64 * 1024,
  compactMaxDelayMs: 5_000,
};

/** Entries that are applied in one step, so that the editor draws once for all of them. */
const ENTRIES_PER_STEP = 50;

export type BridgeProblem =
  /** This entry is skipped, and it stays in the envelope document. */
  | { kind: 'unreadable-entry'; error: Error }
  /** Nothing is lost; the bridge tries again. */
  | { kind: 'seal-failed' | 'open-failed' | 'compaction-failed'; error: Error }
  /** The edit, and each edit after it, stays in the inner document only. */
  | { kind: 'update-too-large'; error: EntryTooLargeError }
  /** The page syncs, but its entries cannot be replaced by a snapshot. */
  | { kind: 'snapshot-too-large'; error: EntryTooLargeError };

export interface BridgeState {
  /**
   * Edits of the inner document that are in no entry yet. They exist in this tab only. What
   * changes while the bridge is read-only is no edit of the member, and does not count.
   */
  pendingLocal: number;
  /** Entries that arrived and are not in the inner document yet. */
  pendingRemote: number;
  /** Why pendingLocal does not go down, or null. */
  localProblem: BridgeProblem | null;
  /** Why pendingRemote does not go down, or null. */
  remoteProblem: BridgeProblem | null;
  /** Entries that this client skipped. */
  unreadable: number;
  stopped: boolean;
}

export interface BridgeOptions {
  envelope: Y.Doc;
  inner: Y.Doc;
  cipher: EntryCipher;
  /**
   * The largest entry that the server takes, in bytes. The bridge writes no larger one: the
   * server would refuse it, and with it all later changes of this client.
   */
  maxEntryBytes: number;
  /** Called once for each unreadable entry, and once each time that another problem starts. */
  onProblem?: (problem: BridgeProblem) => void;
  /** Start with no right to write, as setReadOnly(true). */
  readOnly?: boolean;
  settings?: Partial<BridgeSettings>;
}

export class EntryTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number
  ) {
    super(`An entry of ${bytes} bytes is above the limit of ${limit} bytes`);
    this.name = 'EntryTooLargeError';
  }
}

/** The bridge was stopped before the work was done. */
export class BridgeStoppedError extends Error {
  constructor() {
    super('The sync of the encrypted page was stopped');
    this.name = 'BridgeStoppedError';
  }
}

/** The member may only read the page now: the edit stays in this tab. */
class BridgeReadOnlyError extends Error {
  constructor() {
    super('The encrypted page may only be read');
    this.name = 'BridgeReadOnlyError';
  }
}

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

/** @throws when the document holds something else, a readable page for example */
function envelopeArray(envelope: Y.Doc): Y.Array<unknown> {
  for (const name of envelope.share.keys()) {
    if (name !== ENVELOPE_ARRAY) throw new Error('This is not the envelope document of a page');
  }
  return envelope.getArray(ENVELOPE_ARRAY);
}

/**
 * Refuse a document that holds anything but sealed entries, also where the content is hidden:
 * in a deep type, or in a part that waits for a missing one. The server makes the same check
 * (envelope-guard.ts), but there the content has left the device already.
 * @throws when the document may not be sent
 */
export function assertEnvelopeDocument(envelope: Y.Doc): void {
  envelopeArray(envelope);
  for (const struct of Y.decodeUpdate(Y.encodeStateAsUpdate(envelope)).structs) {
    if (struct instanceof Y.GC || struct instanceof Y.Skip) continue;
    // The name of a root type is a string here. Null: the parent is that of the neighbour
    const parent = struct.parent as unknown;
    const { content } = struct;
    const inArray = (parent === null || parent === ENVELOPE_ARRAY) && struct.parentSub === null;
    const isEntry = content instanceof Y.ContentBinary && hasKnownFormat(content.content);
    if (!inArray || !(isEntry || content instanceof Y.ContentDeleted)) {
      throw new Error('The envelope document of a page holds something that is not sealed');
    }
  }
}

/** Open an entry, and check that the bytes are an update: a damaged one is never half applied. */
async function openUpdate(cipher: EntryCipher, entry: Uint8Array): Promise<Uint8Array> {
  const { bytes } = await cipher.open(entry);
  try {
    Y.decodeUpdate(bytes);
  } catch (error) {
    throw new UnreadableEntryError(error);
  }
  return bytes;
}

function hasKnownFormat(value: unknown): value is Uint8Array {
  if (!(value instanceof Uint8Array)) return false;
  try {
    readEntryKind(value);
    return true;
  } catch {
    // The reason does not matter here; opening the entry reports it
    return false;
  }
}

export class EnvelopeBridge {
  private readonly envelope: Y.Doc;
  private readonly inner: Y.Doc;
  private readonly cipher: EntryCipher;
  private readonly maxEntryBytes: number;
  private readonly onProblem: (problem: BridgeProblem) => void;
  private readonly settings: BridgeSettings;
  private readonly array: Y.Array<unknown>;

  /** Updates of the inner document, oldest first. One leaves only when its entry is written. */
  private readonly local: Uint8Array[] = [];
  /**
   * How many of these, the newest, came while the bridge was read-only. They are kept: an edit
   * after them builds on them, and no other client could apply it alone.
   */
  private held = 0;
  private readOnly: boolean;
  /** Entries from elsewhere, in the order of arrival. One leaves when it is applied or skipped. */
  private readonly received: Uint8Array[] = [];
  /**
   * What happened to each entry. The key is the array that the envelope document holds, not
   * the salt and IV: anybody can write an entry with the salt and IV of another one.
   */
  private readonly entries = new WeakMap<Uint8Array, 'received' | 'applied' | 'unreadable'>();
  /** The entry that this bridge writes now, until the envelope document has it. */
  private writing: Uint8Array | null = null;

  /** All asynchronous work, one piece after the other. */
  private chain: Promise<unknown> = Promise.resolve();
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private compactTimer: ReturnType<typeof setTimeout> | undefined;
  /** After a compaction that failed: no other one before there are more entries than this. */
  private compactAbove = 0;

  private localProblem: BridgeProblem | null = null;
  private remoteProblem: BridgeProblem | null = null;
  private unreadable = 0;
  private stopped = false;
  private readonly listeners = new Set<(state: BridgeState) => void>();
  private readonly applyWaiters: { resolve: () => void; reject: (error: Error) => void }[] = [];

  constructor({
    envelope,
    inner,
    cipher,
    maxEntryBytes,
    onProblem,
    readOnly = false,
    settings,
  }: BridgeOptions) {
    if (envelope === inner) throw new Error('The page and its envelope must be two documents');
    // Else each compaction would leave the entries that it deleted
    if (!envelope.gc) throw new Error('The envelope document needs garbage collection');
    if (!(maxEntryBytes > ENTRY_OVERHEAD_BYTES)) throw new Error('Invalid maximum entry size');
    this.envelope = envelope;
    this.inner = inner;
    this.cipher = cipher;
    this.maxEntryBytes = maxEntryBytes;
    this.onProblem = onProblem ?? (() => undefined);
    this.readOnly = readOnly;
    this.settings = { ...BRIDGE_DEFAULTS, ...settings };
    this.array = envelopeArray(envelope);

    this.array.observe(this.onEnvelopeChange);
    this.inner.on('update', this.onInnerUpdate);
    this.receive(this.array.toArray());
    // Content from before the bridge is in no entry, as far as the bridge can know
    if (inner.store.clients.size > 0) this.queueLocal(Y.encodeStateAsUpdate(inner));
  }

  get state(): BridgeState {
    return {
      pendingLocal: this.local.length - this.held,
      pendingRemote: this.received.length,
      localProblem: this.localProblem,
      remoteProblem: this.remoteProblem,
      unreadable: this.unreadable,
      stopped: this.stopped,
    };
  }

  /** Call `listener` after each change of the state. Returns the function that ends it. */
  subscribe(listener: (state: BridgeState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Whether this member may only read: the bridge then writes no entry. Yjs cleans up the
   * formatting of a text after a change by others, and that is no edit to send for a reader.
   */
  setReadOnly(readOnly: boolean): void {
    if (this.stopped || this.readOnly === readOnly) return;
    this.readOnly = readOnly;
    if (readOnly) return this.clearBatchTimers();
    this.held = 0;
    if (this.local.length > 0) this.sealSoon();
    this.notify();
  }

  /**
   * Seal the edits that wait. Resolves when each edit made before the call is in the envelope
   * document.
   * @throws when one is not: the edits stay in the queue, unless the bridge was stopped
   */
  async flush(): Promise<void> {
    const error = await this.run(() => this.sealLocal());
    if (error) throw error;
  }

  /**
   * Resolves when no received entry waits: each one is in the inner document, or was reported
   * as unreadable.
   * @throws BridgeStoppedError
   */
  whenApplied(): Promise<void> {
    if (this.stopped) return Promise.reject(new BridgeStoppedError());
    if (this.received.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => this.applyWaiters.push({ resolve, reject }));
  }

  /**
   * Replace the entries by a snapshot now. Returns whether it was done. The bridge does this
   * by itself when the entries become too many or too large.
   */
  compact(): Promise<boolean> {
    return this.run(() => this.replaceEntries());
  }

  /**
   * Stop at once: when this returns, the bridge writes to neither document any more, also not
   * the result of work that runs now. Edits that were not sealed are not saved, and
   * `state.pendingLocal` still counts them. Call flush() first when there is time for it.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearBatchTimers();
    clearTimeout(this.retryTimer);
    clearTimeout(this.compactTimer);
    this.array.unobserve(this.onEnvelopeChange);
    this.inner.off('update', this.onInnerUpdate);
    this.applyWaiters.splice(0).forEach(({ reject }) => reject(new BridgeStoppedError()));
    this.notify();
    this.listeners.clear();
  }

  // ---- Local edits ----

  private readonly onInnerUpdate = (update: Uint8Array, origin: unknown): void => {
    // What came out of an entry must not go into a new one
    if (origin === this) return;
    this.queueLocal(update);
  };

  private queueLocal(update: Uint8Array): void {
    this.local.push(update);
    if (this.readOnly) this.held += 1;
    else this.sealSoon();
    this.notify();
  }

  private sealSoon(): void {
    const seal = () => void this.run(() => this.sealLocal());
    clearTimeout(this.batchTimer);
    this.batchTimer = setTimeout(seal, this.settings.batchMs);
    this.maxWaitTimer ??= setTimeout(seal, this.settings.maxWaitMs);
  }

  private clearBatchTimers(): void {
    clearTimeout(this.batchTimer);
    clearTimeout(this.maxWaitTimer);
    this.batchTimer = undefined;
    this.maxWaitTimer = undefined;
  }

  /** Seal what waits now. Returns the error that stopped it, or null. */
  private async sealLocal(): Promise<Error | null> {
    this.clearBatchTimers();
    if (this.readOnly) return this.local.length > this.held ? new BridgeReadOnlyError() : null;
    const count = this.local.length;
    let left = count;
    try {
      while (left > 0) left -= await this.sealNext(left);
    } catch (caught) {
      if (this.stopped) return new BridgeStoppedError();
      const error = toError(caught);
      if (!(error instanceof BridgeReadOnlyError)) this.onSealFailed(error);
      return error;
    }
    if (this.localProblem) {
      this.localProblem = null;
      this.notify();
    }
    // Only after an edit of its own, so that a member who only reads writes nothing
    if (count > 0) this.compactLater();
    return null;
  }

  private onSealFailed(error: Error): void {
    const tooLarge = error instanceof EntryTooLargeError;
    const problem: BridgeProblem = tooLarge
      ? { kind: 'update-too-large', error }
      : { kind: 'seal-failed', error };
    this.localProblem = this.begin(this.localProblem, problem);
    if (!tooLarge) this.retryLater();
    this.notify();
  }

  /** Write one entry with the oldest updates, `most` at most. Returns how many it took. */
  private async sealNext(most: number): Promise<number> {
    const { count, bytes } = this.mergeLocal(most);
    if (this.stopped) throw new BridgeStoppedError();
    const entry = await this.cipher.seal(ENTRY_KIND_UPDATE, bytes);
    if (this.stopped) throw new BridgeStoppedError();
    if (this.readOnly) throw new BridgeReadOnlyError();
    this.write(entry);
    this.local.splice(0, count);
    this.notify();
    return count;
  }

  /**
   * As many of the oldest updates as one entry can hold. An update that is too large stops the
   * ones after it as well: they build on it, and no other client could apply them.
   */
  private mergeLocal(most: number): { count: number; bytes: Uint8Array } {
    const oldest = this.local[0]!;
    this.assertFits(oldest);
    for (let count = most; count > 1; count = Math.floor(count / 2)) {
      const bytes = Y.mergeUpdates(this.local.slice(0, count));
      if (this.sealedSize(bytes) <= this.maxEntryBytes) return { count, bytes };
    }
    return { count: 1, bytes: oldest };
  }

  private sealedSize(bytes: Uint8Array): number {
    return bytes.length + ENTRY_OVERHEAD_BYTES;
  }

  private assertFits(bytes: Uint8Array): void {
    const size = this.sealedSize(bytes);
    if (size > this.maxEntryBytes) throw new EntryTooLargeError(size, this.maxEntryBytes);
  }

  /** Add an entry of this client and delete the ones it replaces, in one transaction. */
  private write(entry: Uint8Array, replaced?: ReadonlySet<unknown>): void {
    this.writing = entry;
    try {
      this.envelope.transact(() => {
        if (replaced) {
          const present = this.array.toArray();
          for (let index = present.length - 1; index >= 0; index--) {
            if (replaced.has(present[index])) this.array.delete(index);
          }
        }
        this.array.push([entry]);
      }, this);
    } catch (error) {
      // Yjs also passes on what an observer threw, after the change was made
      if (this.writing) throw error;
      console.error('An observer of the envelope document failed:', error);
    } finally {
      this.writing = null;
    }
  }

  // ---- Entries from elsewhere ----

  private readonly onEnvelopeChange = (event: Y.YArrayEvent<unknown>): void => {
    const added: unknown[] = [];
    for (const item of event.changes.added) added.push(...item.content.getContent());
    this.receive(added);
  };

  private receive(values: unknown[]): void {
    const before = this.received.length;
    for (const value of values) {
      if (!(value instanceof Uint8Array)) {
        this.skip(new UnreadableEntryError(new Error('the entry is not bytes')));
      } else if (this.writing && sameBytes(value, this.writing)) {
        this.entries.set(value, 'applied');
        this.writing = null;
      } else if (!this.entries.has(value)) {
        this.entries.set(value, 'received');
        this.received.push(value);
      }
    }
    if (this.received.length === before) return;
    void this.run(() => this.applyReceived());
    this.notify();
  }

  private skip(error: UnreadableEntryError): void {
    this.unreadable += 1;
    this.report({ kind: 'unreadable-entry', error });
  }

  private async applyReceived(): Promise<void> {
    while (this.received.length > 0) {
      const { updates, failure } = await this.openNext();
      if (this.stopped) return;
      this.applyUpdates(updates);
      this.received.splice(0, updates.length);
      // An observer of the page may have stopped the bridge
      if (this.stopped) return;
      if (failure) {
        this.remoteProblem = this.begin(this.remoteProblem, {
          kind: 'open-failed',
          error: failure,
        });
        this.retryLater();
        this.notify();
        return;
      }
      this.remoteProblem = null;
      this.notify();
    }
    this.applyWaiters.splice(0).forEach(({ resolve }) => resolve());
  }

  /** Open the next entries, up to the first one that cannot be opened now but perhaps later. */
  private async openNext() {
    const updates: { entry: Uint8Array; update: Uint8Array | UnreadableEntryError }[] = [];
    for (const entry of this.received.slice(0, ENTRIES_PER_STEP)) {
      if (this.stopped) break;
      try {
        updates.push({ entry, update: await openUpdate(this.cipher, entry) });
      } catch (error) {
        if (!(error instanceof UnreadableEntryError)) return { updates, failure: toError(error) };
        updates.push({ entry, update: error });
      }
    }
    return { updates, failure: null };
  }

  private applyUpdates(
    updates: { entry: Uint8Array; update: Uint8Array | UnreadableEntryError }[]
  ): void {
    const skipped: UnreadableEntryError[] = [];
    const apply = (update: Uint8Array | UnreadableEntryError) => {
      if (update instanceof UnreadableEntryError) return update;
      try {
        Y.applyUpdate(this.inner, update, this);
        return null;
      } catch (error) {
        return new UnreadableEntryError(error);
      }
    };
    try {
      this.inner.transact(() => {
        for (const { entry, update } of updates) {
          const error = apply(update);
          this.entries.set(entry, error ? 'unreadable' : 'applied');
          if (error) skipped.push(error);
        }
      }, this);
    } catch (error) {
      // From an observer, after the updates were applied
      console.error('An observer of the page failed:', error);
    }
    skipped.forEach((error) => this.skip(error));
  }

  // ---- Compaction ----

  /** The entries whose whole effect is in the inner document. Only these may be replaced. */
  private appliedEntries(): Uint8Array[] {
    return this.array
      .toArray()
      .filter(
        (value): value is Uint8Array =>
          value instanceof Uint8Array && this.entries.get(value) === 'applied'
      );
  }

  private needsCompaction(): boolean {
    // Unreadable entries do not count: they stay, and would cause one compaction after another
    const entries = this.appliedEntries();
    if (entries.length < 2 || entries.length <= this.compactAbove) return false;
    const { compactEntries, compactGrowth, compactMinBytes } = this.settings;
    if (entries.length > compactEntries) return true;
    const bytes = entries.reduce((sum, entry) => sum + entry.length, 0);
    const snapshot = entries.findLast((entry) => readEntryKind(entry) === ENTRY_KIND_SNAPSHOT);
    return bytes > compactGrowth * Math.max(snapshot?.length ?? 0, compactMinBytes);
  }

  private compactLater(): void {
    if (this.stopped || this.compactTimer !== undefined || !this.needsCompaction()) return;
    this.compactTimer = setTimeout(() => {
      this.compactTimer = undefined;
      // Another client may have done it during the wait
      void this.run(async () => this.needsCompaction() && (await this.replaceEntries()));
    }, Math.random() * this.settings.compactMaxDelayMs);
  }

  private async replaceEntries(): Promise<boolean> {
    if ((await this.sealLocal()) !== null) return false;
    await this.applyReceived();
    // Not while an entry waits (it may open later) or has an unknown format (a newer app wrote
    // it). An entry that fails its tag is no obstacle: it stays, and the state keeps the changes
    // that build on it. Else one junk entry would stop all compaction of the page.
    if (this.stopped || this.readOnly || this.received.length > 0) return false;
    if (!this.array.toArray().every(hasKnownFormat)) return false;

    // No wait between these two: the state must hold each entry that is deleted for it
    const replaced = new Set<unknown>(this.appliedEntries());
    const state = Y.encodeStateAsUpdate(this.inner);
    return replaced.size > 1 && this.writeSnapshot(state, replaced);
  }

  private async writeSnapshot(state: Uint8Array, replaced: ReadonlySet<unknown>): Promise<boolean> {
    try {
      this.assertFits(state);
      const snapshot = await this.cipher.seal(ENTRY_KIND_SNAPSHOT, state);
      if (this.stopped || this.readOnly) return false;
      this.write(snapshot, replaced);
    } catch (caught) {
      if (this.stopped) return false;
      const error = toError(caught);
      this.compactAbove = replaced.size + this.settings.compactEntries;
      this.report(
        error instanceof EntryTooLargeError
          ? { kind: 'snapshot-too-large', error }
          : { kind: 'compaction-failed', error }
      );
      return false;
    }
    this.compactAbove = 0;
    return true;
  }

  // ---- Shared parts ----

  private run<T>(task: () => Promise<T>): Promise<T> {
    const done = this.chain.then(task);
    // The tasks handle what can go wrong. Anything else is a bug, and must not stop later work
    this.chain = done.catch((error: unknown) => console.error('The page bridge failed:', error));
    return done;
  }

  private retryLater(): void {
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = undefined;
      void this.run(() => this.applyReceived());
      void this.run(() => this.sealLocal());
    }, this.settings.retryMs);
  }

  /** Report a problem when it starts, not each time that a new try fails. */
  private begin(present: BridgeProblem | null, next: BridgeProblem): BridgeProblem {
    if (present?.kind !== next.kind) this.report(next);
    return next;
  }

  private report(problem: BridgeProblem): void {
    this.callOut(() => this.onProblem(problem));
  }

  private notify(): void {
    const { state } = this;
    for (const listener of [...this.listeners]) this.callOut(() => listener(state));
  }

  /** An error of a caller must not break off the work here. */
  private callOut(call: () => void): void {
    try {
      call();
    } catch (error) {
      console.error('A listener of the page bridge failed:', error);
    }
  }
}

/**
 * The page in a stored envelope document, with no provider and no bridge.
 * `complete` is false when an entry did not open, or a change builds on one that is missing: the
 * document then lacks a part of the page, and no answer about lost edits may rest on it.
 * @throws when the bytes are no envelope document, or the key cannot be used now
 */
export async function openEnvelopeState(
  bytes: Uint8Array,
  cipher: EntryCipher
): Promise<{ doc: Y.Doc; complete: boolean }> {
  const envelope = new Y.Doc();
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(envelope, bytes);
    let complete = isWhole(envelope);
    for (const entry of envelopeArray(envelope).toArray()) {
      try {
        if (!(entry instanceof Uint8Array)) throw new UnreadableEntryError('not bytes');
        Y.applyUpdate(doc, await openUpdate(cipher, entry));
      } catch (error) {
        if (!(error instanceof UnreadableEntryError)) throw error;
        complete = false;
      }
    }
    return { doc, complete: complete && isWhole(doc) };
  } catch (error) {
    doc.destroy();
    throw error;
  } finally {
    envelope.destroy();
  }
}

/** No part of an update waits for another one. */
const isWhole = ({ store }: Y.Doc) => !store.pendingStructs && !store.pendingDs;

/**
 * A whole page as a new envelope document with one snapshot, with no provider and no bridge.
 * The server takes it as the state of a new page.
 * @throws when `state` is not the state of a page, or the key cannot be used now
 */
export async function sealEnvelopeState(
  state: Uint8Array,
  cipher: EntryCipher
): Promise<Uint8Array> {
  Y.decodeUpdate(state);
  const entry = await cipher.seal(ENTRY_KIND_SNAPSHOT, state);
  const envelope = new Y.Doc();
  try {
    envelopeArray(envelope).push([entry]);
    return Y.encodeStateAsUpdate(envelope);
  } finally {
    envelope.destroy();
  }
}
