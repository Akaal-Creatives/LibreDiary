/**
 * One open page of a workspace with content format 2: its readable document, the envelope
 * document that syncs, the bridge between them, and the copy on this device. The editor of a
 * page and the download of a kept page both use it. No Vue here, and no provider: the owner
 * connects one to `envelope` and reports its state.
 *
 * These rules hold for every session:
 * - The envelope document holds sealed entries only before a provider may meet it.
 * - A session that opens waits for the one of the same page that closes: it must load a copy
 *   that holds the last edits.
 * - When the keys go, all work stops before they are zeroed, and nothing is written after.
 */
import * as Y from 'yjs';
import { ENVELOPE_ARRAY } from '@librediary/shared/utils';
import {
  BridgeStoppedError,
  EnvelopeBridge,
  assertEnvelopeDocument,
  openEnvelopeState,
  type BridgeProblem,
  type BridgeSettings,
} from './e2ee-doc';
import type { EntryCipher } from './entry-cipher';
import { beforeKeysCleared } from './key-lifecycle';
import type { LocalDocPersistence } from './local-ydoc';
import { containsState } from './contains-state';
import { openPageWork } from './open-page-work';

/** How long a page that closes waits for its last edits to be sealed. */
const CLOSE_LIMIT_MS = 5_000;

export interface EnvelopeSessionOptions {
  /** Names the copy on this device: user, workspace, page and history. */
  key: string;
  /**
   * Reads the key of the workspace: null when this tab has none. A function, because the
   * session must know of a lock from before the key is read: a key that was read first could
   * be zeroes when the session starts.
   */
  cipher: () => Promise<EntryCipher | null>;
  /** See BridgeOptions. */
  maxEntryBytes: number;
  /** The document for the readable page. Absent: a new one. */
  inner?: Y.Doc;
  /**
   * Load the copy of this device into the envelope document, and keep it saved. Each key of the
   * workspace has a copy of its own (see copyLineage()): `keyEpoch` says which one.
   */
  openLocal: (envelope: Y.Doc, keyEpoch: number) => Promise<LocalDocPersistence | null>;
  readOnly: boolean;
  onProblem?: (problem: BridgeProblem) => void;
  /** The copy on this device is no envelope document. It stays as it is, and is not used. */
  onForeignCopy?: () => void;
  /** Something changed that `synced` or `unsyncedCount` depends on. */
  onChange?: () => void;
  /** The member asked for a lock or a sign-out: take no more edits. */
  onFinish?: () => void;
  /** The keys go now: drop the provider and every use of the page, before this returns. */
  onAborted?: () => void;
  /** Edits may be lost: they were not sealed, or not sent, when the session ended. */
  onEditsLost?: () => void;
  settings?: Partial<BridgeSettings>;
}

interface ProviderState {
  synced: boolean;
  /** Changes of the envelope document that the server has not confirmed. */
  unsynced: number;
}

export interface ServerRead {
  doc: Y.Doc;
  readOnly: boolean;
  /** False: a part of the page on the server could not be read. */
  complete: boolean;
  /** The server holds everything that this device could send. */
  holdsDevice: boolean;
}

/** There is no key for the workspace in this tab: it is locked. */
export class NoWorkspaceKeyError extends Error {
  constructor() {
    super('There is no key for the encrypted workspace');
    this.name = 'NoWorkspaceKeyError';
  }
}

const live = new Set<EnvelopeSession>();
const closing = new Map<string, Promise<void>>();

beforeKeysCleared(() => [...live].forEach((session) => session.abort()));

function within<T>(work: Promise<T>, limitMs: number): Promise<T | 'late'> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), limitMs);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export class EnvelopeSession {
  readonly inner: Y.Doc;
  envelope = new Y.Doc();
  private bridge: EnvelopeBridge | null = null;
  private local: LocalDocPersistence | null = null;
  private provider: ProviderState | null = null;
  private cipher: EntryCipher | null = null;
  /**
   * An edit of this device is sealed, and the server did not confirm it: one of this session,
   * or one that the copy on the device brings from an earlier visit. Entries alone say nothing:
   * the copy of each page has them.
   */
  private unsent = false;
  private ended = false;
  private finishing = false;
  private closed: Promise<void> | null = null;
  private readonly waiters = new Set<() => void>();

  private constructor(private readonly options: EnvelopeSessionOptions) {
    this.inner = options.inner ?? new Y.Doc();
  }

  /**
   * Resolves when the copy of this device is in the readable document, so that a check before
   * the sync sees all of it.
   * @throws NoWorkspaceKeyError when there was no key
   * @throws BridgeStoppedError when the keys went meanwhile
   */
  static async open(options: EnvelopeSessionOptions): Promise<EnvelopeSession> {
    const session = new EnvelopeSession(options);
    // Before the first wait: from here on, a lock ends the session
    live.add(session);
    try {
      await session.start();
      return session;
    } catch (error) {
      // With no key nothing was opened, so there is nothing to tell the owner about
      if (session.cipher) session.abort();
      else session.release();
      throw error;
    }
  }

  private async start(): Promise<void> {
    const cipher = await this.options.cipher();
    this.assertOpen();
    if (!cipher) throw new NoWorkspaceKeyError();
    this.cipher = cipher;
    await closing.get(this.options.key);
    this.assertOpen();
    await this.loadCopy();
    this.assertOpen();
    const { maxEntryBytes, readOnly, onProblem, settings } = this.options;
    // The awareness of the provider has the id of the envelope document, and the editor knows
    // its own caret by the id of the readable one
    this.inner.clientID = this.envelope.clientID;
    this.unsent = this.local?.unsent ?? false;
    this.envelope.on('update', this.onEnvelopeUpdate);
    this.bridge = new EnvelopeBridge({
      envelope: this.envelope,
      inner: this.inner,
      cipher,
      maxEntryBytes,
      readOnly,
      ...(onProblem && { onProblem }),
      ...(settings && { settings }),
    });
    this.bridge.subscribe(() => this.changed());
    openPageWork.add(this);
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', this.onBeforeUnload);
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    await this.bridge.whenApplied();
  }

  private assertOpen(): void {
    if (this.ended) throw new BridgeStoppedError();
  }

  private async loadCopy(): Promise<void> {
    const local = await this.options.openLocal(this.envelope, this.keyEpoch);
    if (this.ended) {
      await local?.stop();
      return;
    }
    try {
      assertEnvelopeDocument(this.envelope);
      this.local = local;
    } catch (error) {
      console.error('The copy of an encrypted page on this device is not used:', error);
      // Not destroy(): that could write the copy again
      await local?.stop();
      this.envelope.destroy();
      this.envelope = new Y.Doc();
      this.options.onForeignCopy?.();
    }
  }

  // ---- State ----

  /**
   * The number of the key that seals every entry of this session. The name under which the
   * envelope document syncs must have it: see envelopeDocumentName().
   */
  get keyEpoch(): number {
    if (!this.cipher) throw new Error('The session of an encrypted page has no key');
    return this.cipher.keyEpoch;
  }

  get hasEntries(): boolean {
    return this.envelope.getArray(ENVELOPE_ARRAY).length > 0;
  }

  private get hasUnsealed(): boolean {
    return !!this.bridge && this.bridge.state.pendingLocal > 0;
  }

  /** This session keeps a copy on the device. Not so with a foreign copy, which must stay. */
  get keepsCopy(): boolean {
    return this.local !== null;
  }

  /** The document of the server is here, and each entry of it is in the readable page. */
  get synced(): boolean {
    return !this.ended && !!this.provider?.synced && this.bridge?.state.pendingRemote === 0;
  }

  /** How many changes of this device the server does not have, as far as this tab knows. */
  get unsyncedCount(): number {
    // A provider counts its first question to the server as a change, until the answer
    const sealed = this.provider?.synced ? this.provider.unsynced : Number(this.unsent);
    return (this.bridge?.state.pendingLocal ?? 0) + sealed;
  }

  /** False: an entry did not open, or a change builds on one that is missing. */
  get complete(): boolean {
    const { store } = this.inner;
    return this.bridge?.state.unreadable === 0 && !store.pendingStructs && !store.pendingDs;
  }

  /** The state of the provider of `envelope`, or null when there is none any more. */
  setProvider(state: ProviderState | null): void {
    this.provider = state;
    this.changed();
  }

  setReadOnly(readOnly: boolean): void {
    // After the last edits were asked for, nobody gets the right to write again
    if (!this.finishing) this.bridge?.setReadOnly(readOnly);
  }

  private readonly onEnvelopeUpdate = (_update: Uint8Array, origin: unknown): void => {
    if (origin === this.bridge) this.setUnsent(true);
  };

  private setUnsent(unsent: boolean): void {
    if (this.unsent === unsent) return;
    this.unsent = unsent;
    this.local?.setUnsent(unsent);
  }

  /** The server has each entry of this document. For an owner that reports no provider. */
  confirmed(): void {
    this.setUnsent(false);
  }

  private changed(): void {
    if (this.provider?.synced && this.unsyncedCount === 0) this.setUnsent(false);
    if (!this.ended && !this.closed) this.options.onChange?.();
    this.waiters.forEach((check) => check());
  }

  // ---- Work ----

  /** See EnvelopeBridge.whenApplied(). */
  whenApplied(): Promise<void> {
    return this.bridge?.whenApplied() ?? Promise.reject(new BridgeStoppedError());
  }

  /** Replace the entries by a snapshot, for a page that is full. */
  compact(): Promise<boolean> {
    return this.bridge?.compact() ?? Promise.resolve(false);
  }

  /**
   * The page as the server holds it, opened, from the envelope document that `read` gives.
   * The caller destroys the document.
   */
  async openServer(read: { doc: Y.Doc; readOnly: boolean }): Promise<ServerRead> {
    try {
      if (this.ended || !this.cipher) throw new BridgeStoppedError();
      const opened = await openEnvelopeState(Y.encodeStateAsUpdate(read.doc), this.cipher);
      if (this.ended) {
        opened.doc.destroy();
        throw new BridgeStoppedError();
      }
      const { pendingStructs, pendingDs } = this.envelope.store;
      const holdsDevice =
        this.bridge?.state.pendingLocal === 0 &&
        !pendingStructs &&
        !pendingDs &&
        containsState(read.doc, this.envelope);
      return { ...opened, readOnly: read.readOnly, holdsDevice };
    } finally {
      read.doc.destroy();
    }
  }

  /** Seal what waits, also what comes meanwhile. Returns whether nothing waits any more. */
  private async seal(limitMs: number): Promise<boolean> {
    const bridge = this.bridge;
    if (!bridge) return true;
    const all = async () => {
      while (bridge.state.pendingLocal > 0 && !bridge.state.stopped) await bridge.flush();
    };
    try {
      await within(all(), limitMs);
    } catch (error) {
      console.warn('The last edits of an encrypted page were not sealed:', error);
    }
    return bridge.state.pendingLocal === 0;
  }

  /** For openPageWork: the keys go next, also when the edits are not on the server by then. */
  async finish(limitMs: number): Promise<void> {
    // First: the owner takes the right to write away, and the last edits must still be sealed
    this.finishing = true;
    this.options.onFinish?.();
    const until = Date.now() + limitMs;
    // A field that the owner closes now puts its text into the page
    await new Promise((resolve) => setTimeout(resolve, 0));
    await this.seal(limitMs);
    await this.whenSent(until - Date.now());
  }

  /** Wait until the server has every edit of this device. */
  private async whenSent(limitMs: number): Promise<void> {
    if (!this.provider) return;
    const confirmed = new Promise<void>((resolve) => {
      const check = () => {
        if (this.unsent && !this.ended) return;
        this.waiters.delete(check);
        resolve();
      };
      this.waiters.add(check);
      check();
    });
    await within(confirmed, Math.max(0, limitMs));
  }

  // ---- End ----

  /**
   * The page closes: seal the last edits, then `detach` the provider, then save and release the
   * copy. The next session of the same page waits for it.
   */
  close(detach: () => void = () => undefined): Promise<void> {
    if (this.closed) return this.closed;
    const { key } = this.options;
    this.closed = this.ended ? Promise.resolve() : this.shutDown(detach);
    const done = this.closed
      .catch((error: unknown) => {
        console.warn('Failed to save the local copy of an encrypted page:', error);
      })
      .then(() => {
        if (closing.get(key) === done) closing.delete(key);
      });
    closing.set(key, done);
    return done;
  }

  private async shutDown(detach: () => void): Promise<void> {
    let kept = await this.seal(CLOSE_LIMIT_MS);
    if (!this.local) {
      // Only the server can keep the edits
      await this.whenSent(CLOSE_LIMIT_MS);
      kept &&= !this.unsent;
    }
    detach();
    if (this.ended) return;
    if (!kept) this.options.onEditsLost?.();
    this.bridge?.stop();
    try {
      await this.local?.destroy();
    } finally {
      this.release();
    }
  }

  /** The keys go: stop everything, synchronously. What is not sealed by now is lost. */
  abort(): void {
    if (this.ended) return;
    const lost = this.hasUnsealed || this.unsent;
    this.ended = true;
    this.bridge?.stop();
    this.local?.stop().catch((error: unknown) => {
      console.warn('Failed to release the local copy of an encrypted page:', error);
    });
    this.options.onAborted?.();
    this.release();
    if (lost) this.options.onEditsLost?.();
    this.changed();
  }

  private release(): void {
    this.ended = true;
    live.delete(this);
    openPageWork.remove(this);
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this.onBeforeUnload);
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
    this.envelope.off('update', this.onEnvelopeUpdate);
    this.inner.destroy();
    this.envelope.destroy();
  }

  /** Seal the last edits, and put them into the copy of this device with no wait. */
  private async saveNow(): Promise<void> {
    await this.seal(CLOSE_LIMIT_MS);
    try {
      await this.local?.save();
    } catch (error) {
      console.warn('Failed to save the local copy of an encrypted page:', error);
    }
  }

  /**
   * Ask the member to stay while an edit exists in this tab only. Nobody can wait for a seal or
   * a write here, but the save starts, for a member who stays or a browser that is slow.
   */
  private readonly onBeforeUnload = (event: BeforeUnloadEvent): void => {
    const onDevice = !!this.local && !this.local.hasUnsaved;
    if (!this.hasUnsealed && (onDevice || !this.unsent)) return;
    event.preventDefault();
    void this.saveNow();
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'hidden') void this.saveNow();
  };
}
