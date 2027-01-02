/**
 * A collaboration server in memory, and the provider that talks to it, for tests. It keeps the
 * order of the real ones: connect, authenticate, exchange the states, then single updates, each
 * of them confirmed. It records all bytes that a client sends. Use it as the mock of
 * '@hocuspocus/provider'.
 */
import * as Y from 'yjs';
import { containsState } from '@/services/contains-state';

interface ProviderOptions {
  name: string;
  document: Y.Doc;
  token?: () => Promise<string>;
  onStatus?: (e: { status: string }) => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onAuthenticated?: (e: { scope: string }) => void;
  onAuthenticationFailed?: (e: { reason: string }) => void;
  onSynced?: (e: { state: boolean }) => void;
  onUnsyncedChanges?: (e: { number: number }) => void;
  onClose?: (e: { event: { code: number; reason: string } }) => void;
  onStateless?: (e: { payload: string }) => void;
}

export const hub = {
  /** The documents of the server, by name. */
  docs: new Map<string, Y.Doc>(),
  providers: [] as FakeProvider[],
  /** Every update that a client sent, also a refused one. */
  sent: [] as Uint8Array[],
  online: true,
  /** How long a connection takes. */
  delayMs: 0,
  readOnly: false,
  /** Why the server takes no connection to a document with this name, or null. */
  refuseName: (_name: string): string | null => null,
  /** Why the server refuses an update, or null. */
  refuse: (_update: Uint8Array): string | null => null,

  doc(name: string): Y.Doc {
    const doc = this.docs.get(name) ?? new Y.Doc();
    this.docs.set(name, doc);
    return doc;
  },
  open: () => hub.providers.filter((provider) => !provider.destroyed),
  goOffline() {
    this.online = false;
    this.open().forEach((provider) => provider.drop());
  },
  goOnline() {
    this.online = true;
    this.open().forEach((provider) => provider.connect());
  },
  reset() {
    this.docs.clear();
    this.providers.splice(0).forEach((provider) => provider.destroy());
    this.sent = [];
    this.online = true;
    this.delayMs = 0;
    this.readOnly = false;
    this.refuse = () => null;
    this.refuseName = () => null;
  },
};

/** Nobody else is on the page: the editor asks, and carets are not part of these tests. */
class NoAwareness {
  constructor(readonly clientID: number) {}
  getStates = () => new Map<number, unknown>();
  getLocalState = () => null;
  setLocalStateField = () => undefined;
  on = () => undefined;
  off = () => undefined;
}

export class FakeProvider {
  unsyncedChanges = 0;
  destroyed = false;
  readonly awareness: NoAwareness;
  private linked = false;

  constructor(readonly options: ProviderOptions) {
    this.awareness = new NoAwareness(options.document.clientID);
    hub.providers.push(this);
    options.document.on('update', this.onUpdate);
    this.connect();
  }

  private get server() {
    return hub.doc(this.options.name);
  }

  connect(): void {
    setTimeout(() => {
      if (this.destroyed || this.linked || !hub.online) return;
      const { document, ...on } = this.options;
      if (this.isNameRefused()) return;
      this.linked = true;
      on.onStatus?.({ status: 'connected' });
      on.onConnect?.();
      on.onAuthenticated?.({ scope: hub.readOnly ? 'readonly' : 'read-write' });
      this.count(1);
      const missing = Y.encodeStateAsUpdate(document, Y.encodeStateVector(this.server));
      if (!this.push(missing)) return;
      Y.applyUpdate(
        document,
        Y.encodeStateAsUpdate(this.server, Y.encodeStateVector(document)),
        this
      );
      this.server.on('update', this.onServerUpdate);
      on.onSynced?.({ state: true });
      if (this.isTaken()) this.count(0);
    }, hub.delayMs);
  }

  /** The server takes no connection to this document, and says why. */
  private isNameRefused(): boolean {
    const reason = hub.refuseName(this.options.name);
    if (reason) this.options.onAuthenticationFailed?.({ reason });
    return reason !== null;
  }

  /**
   * The answer of the server to an update. For a viewer it is "no" while their document holds
   * something that the server lacks: the changes then stay unsynced, and the page stays open.
   */
  private isTaken(): boolean {
    return !hub.readOnly || containsState(this.server, this.options.document);
  }

  /** Send bytes. False: the server refused them and closed the document. */
  private push(update: Uint8Array): boolean {
    hub.sent.push(update);
    if (hub.readOnly) return true;
    // Two bytes: an update with nothing in it
    const reason = update.length > 2 ? hub.refuse(update) : null;
    if (reason) {
      this.closeWith(reason);
      return false;
    }
    Y.applyUpdate(this.server, update, this);
    return true;
  }

  /** The server closes the document, and the socket stays open. */
  closeWith(reason: string): void {
    this.linked = false;
    this.server.off('update', this.onServerUpdate);
    this.options.onClose?.({ event: { code: 1000, reason } });
  }

  drop(): void {
    if (!this.linked) return;
    this.linked = false;
    this.server.off('update', this.onServerUpdate);
    this.options.onStatus?.({ status: 'disconnected' });
    this.options.onDisconnect?.();
  }

  private count(number: number): void {
    this.unsyncedChanges = number;
    this.options.onUnsyncedChanges?.({ number });
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    this.count(this.unsyncedChanges + 1);
    if (this.linked && this.push(update) && this.isTaken()) this.count(this.unsyncedChanges - 1);
  };

  private readonly onServerUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin !== this) Y.applyUpdate(this.options.document, update, this);
  };

  setAwarenessField = () => undefined;

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.linked = false;
    this.server.off('update', this.onServerUpdate);
    this.options.document.off('update', this.onUpdate);
  }
}
