import { ref, shallowRef, onUnmounted, watch, toValue, type MaybeRefOrGetter } from 'vue';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import type { LocalDocPersistence } from '@/services/local-ydoc';
import { removeDocSyncState, setDocSyncState } from '@/services/doc-sync-state';
import type { EnvelopeSession } from '@/services/envelope-session';
import { envelopeDocumentName } from '@librediary/shared/utils';
import type { SyncFormat } from '@/services/sync-format';
import type { SealedSync } from './useSealedSync';

export interface CollaborationUser {
  name: string;
  color: string;
  clientId?: number;
}

export interface UseCollaborationOptions {
  /** Document name - can be a string, ref, or getter for reactivity */
  documentName: MaybeRefOrGetter<string | null>;
  /** Enable/disable collaboration - can be a boolean, ref, or getter */
  enabled?: MaybeRefOrGetter<boolean>;
  /**
   * The Yjs history of a page that may sync. Null or absent: no provider is
   * created, and the document is the local copy only.
   */
  syncLineage?: MaybeRefOrGetter<string | null>;
  /**
   * The history whose local copy is opened, when the page is not fetched yet or cannot
   * be (offline): from the cached page. The provider never uses it. Absent: `syncLineage`.
   */
  localLineage?: MaybeRefOrGetter<string | null>;
  /** The server closed the document: fetch the state of the page again. */
  onServerReset?: () => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
  /** The server sent a message to everyone who has the document open: its text, as JSON. */
  onStateless?: (payload: string) => void;
  onSynced?: () => void;
  /**
   * The provider reports how many changes the server has not confirmed. Zero after a sync
   * means that this document is the state of the server.
   */
  onUnsyncedChanges?: (count: number) => void;
  /**
   * Asked before the provider is attached to the document, for every attach. It resolves true
   * to attach, and false to hold the provider back: it is attached later, when `retryGate()`
   * runs and the gate says true. A throw holds the provider back too. The answer of a gate
   * that is out of date (another document, another history, a newer ask) is dropped.
   */
  gate?: (request: { doc: Y.Doc; docName: string; lineage: string }) => Promise<boolean>;
  onAuthenticationFailed?: (reason: string) => void;
  /**
   * Load the local copy of the document into `doc` and keep it saved.
   * Resolves (null: no local copy for this document) before the provider
   * connects, so the server sync merges into the local state.
   */
  openLocal?: (doc: Y.Doc, documentName: string) => Promise<LocalDocPersistence | null>;
  /**
   * For a workspace whose live pages sync as sealed entries (content format 2): the provider
   * and the local copy then have the envelope document, and `ydoc` is the readable page.
   */
  sealed?: SealedSync;
}

/** The server refused the session: the user must sign in again. */
export class SessionExpiredError extends Error {
  constructor() {
    super('The session has expired');
    this.name = 'SessionExpiredError';
  }
}

/** Reasons of the server's sync gate. The page handles them: they are no error. */
export type GateRefusal = 'page-not-synced' | 'update-or-reload';

export function isGateRefusal(reason: string): reason is GateRefusal {
  return reason === 'page-not-synced' || reason === 'update-or-reload';
}

/** The server closed an encrypted page because of what this client sent. */
const ENTRY_REFUSALS = {
  'plain-content-refused': 'refused',
  'entry-too-large': 'too-large',
  'document-full': 'page-full',
} as const;

const isEntryRefusal = (reason: string): reason is keyof typeof ENTRY_REFUSALS =>
  Object.hasOwn(ENTRY_REFUSALS, reason);

// Cache the WS token to avoid fetching on every connection
let cachedWsToken: { token: string; expiresAt: number } | null = null;

/** Clear the cached WS token — call on logout to prevent stale tokens. */
export function clearWsTokenCache() {
  cachedWsToken = null;
}

/**
 * Fetch a WebSocket authentication token from the API
 * This token is short-lived (5 minutes) and used for WebSocket auth
 * since httpOnly cookies can't be accessed by JavaScript
 * @returns null when the token could not be fetched (offline, server error)
 * @throws SessionExpiredError when the server answers 401
 */
export async function getWsToken(): Promise<string | null> {
  // Check cache first (with 30 second buffer before expiry)
  if (cachedWsToken && Date.now() < cachedWsToken.expiresAt - 30000) {
    return cachedWsToken.token;
  }

  try {
    return await fetchWsToken();
  } catch (error) {
    if (error instanceof SessionExpiredError) throw error;
    console.warn('Error fetching WS token:', error);
    return null;
  }
}

async function fetchWsToken(): Promise<string | null> {
  // Use same origin to leverage Vite's proxy in development
  // This ensures cookies are sent properly (same-origin requests)
  const response = await fetch('/api/v1/auth/ws-token', {
    method: 'GET',
    credentials: 'include', // Include cookies for authentication
  });

  if (response.status === 401) {
    cachedWsToken = null;
    throw new SessionExpiredError();
  }
  if (!response.ok) {
    console.warn('Failed to fetch WS token:', response.status);
    return null;
  }

  const data = await response.json();
  const token: string | undefined = data.success ? data.data?.token : undefined;
  if (!token) return null;
  cachedWsToken = { token, expiresAt: Date.now() + data.data.expiresIn };
  return token;
}

/** WebSocket URL of a collaboration document, from VITE_API_URL (strips /api/v1). */
export function getWebSocketUrl(docName: string): string {
  const apiUrl = import.meta.env.VITE_API_URL || `${window.location.origin}/api/v1`;
  const url = new URL(apiUrl);
  const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${url.host}/collaboration/${docName}`;
}

export function useCollaboration(options: UseCollaborationOptions) {
  // Track current document name for reconnection detection
  let currentDocumentName: string | null = null;

  // State
  const isConnected = ref(false);
  const isSynced = ref(false);
  const isConnecting = ref(false);
  const connectionError = ref<string | null>(null);
  /** The local copy of the document is loaded (or there is none to load). */
  const isLocalLoaded = ref(false);
  /** The session expired. Local edits are kept; the user must sign in to sync. */
  const sessionExpired = ref(false);
  /** The server accepted this user for reading only: it rejects their changes. */
  const isReadOnly = ref(false);
  const connectedUsers = ref<CollaborationUser[]>([]);

  // Yjs document and provider (use shallowRef to avoid reactivity issues)
  const ydoc = shallowRef<Y.Doc | null>(null);
  const provider = shallowRef<HocuspocusProvider | null>(null);
  let local: LocalDocPersistence | null = null;
  /** The lineage the provider was last opened with; null when it was closed. */
  let providerLineage: string | null = null;
  /**
   * The history the document was made for. Its local copy belongs to that history, so a
   * page that becomes live gets a new document: a copy of another history never meets the
   * provider.
   */
  let docLineage: string | null = null;
  /** The open encrypted page. It belongs to `ydoc`, and has the document of the provider. */
  let session: EnvelopeSession | null = null;
  /** The format of the workspace when the document was opened. */
  let openFormat: SyncFormat = 'readable';
  /**
   * The server refused an entry of the open session. Each new connection would send it again,
   * so there is none for this document. `compacting`: one more try, with fewer entries.
   */
  let refusal: 'none' | 'compacting' | 'retried' | 'final' = 'none';
  /** onSynced was called for the provider that is attached now. */
  let syncAnnounced = false;

  // Incremented by every connect() and disconnect(): an older connect() that
  // is still awaiting must not attach to a newer document.
  let generation = 0;
  // Incremented by every ask of the gate: an older answer is dropped.
  let gateRun = 0;

  // Called by the provider on every (re)connect, so each attempt gets a
  // fresh token. A throw makes the provider report authenticationFailed.
  async function provideToken(): Promise<string> {
    try {
      return (await getWsToken()) ?? '';
    } catch (error) {
      if (error instanceof SessionExpiredError) sessionExpired.value = true;
      throw error;
    }
  }

  async function loadLocal(doc: Y.Doc, docName: string): Promise<LocalDocPersistence | null> {
    if (!options.openLocal) return null;
    try {
      return await options.openLocal(doc, docName);
    } catch (error) {
      // No local copy (private mode, quota): go on with the server only.
      console.warn('Failed to load the local copy of the document:', error);
      return null;
    }
  }

  /** The history that the local copy belongs to: the fetched one, else the cached one. */
  function copyLineage(): string | null {
    return toValue(options.syncLineage) ?? toValue(options.localLineage) ?? null;
  }

  /**
   * Null: not known, so nothing may open or sync. With nobody signed in there is no copy on
   * this device to send either, and the server asks for a session and for the right name of the
   * document before it takes any content.
   */
  function formatToOpen(): SyncFormat | null {
    const { sealed } = options;
    if (!sealed) return 'readable';
    return sealed.format() ?? (sealed.signedIn() ? null : 'readable');
  }

  // Initialize collaboration
  async function connect() {
    const docName = toValue(options.documentName);
    const isEnabled = toValue(options.enabled) ?? true;

    // Don't connect if disabled or no document name
    if (!isEnabled || !docName || ydoc.value) return;
    // The format of the workspace is not known: open nothing. The watcher below opens it later
    const workspaceFormat = formatToOpen();
    if (!workspaceFormat) return;
    openFormat = workspaceFormat;

    const gen = ++generation;
    currentDocumentName = docName;
    isConnecting.value = true;
    connectionError.value = null;
    sessionExpired.value = false;

    // Load the local copy before the provider connects, so the editor works
    // offline and the server sync merges into the local state.
    const doc = new Y.Doc();
    ydoc.value = doc;
    docLineage = copyLineage();
    const format = openFormat === 'envelope' && !docLineage ? 'readable' : openFormat;
    if (format !== 'readable') return connectSealed(format, docName, doc, gen);
    const persistence = await loadLocal(doc, docLineage ? `${docName}/${docLineage}` : docName);
    if (gen !== generation) {
      // disconnect() or a newer connect() ran meanwhile
      persistence?.destroy().catch((error: unknown) => {
        console.warn('Failed to save the local copy of the document:', error);
      });
      doc.destroy();
      return;
    }
    local = persistence;
    isLocalLoaded.value = true;
    isConnecting.value = false;
    syncProvider();
  }

  /** connect() for a page that syncs as sealed entries. `doc` is for the readable page. */
  async function connectSealed(
    format: 'envelope' | 'unknown',
    docName: string,
    doc: Y.Doc,
    gen: number
  ) {
    const sealed = options.sealed!;
    sealed.reset();
    refusal = 'none';
    let made: EnvelopeSession | null = null;
    if (format === 'envelope' && docLineage) {
      const hooks = {
        onChange: () => {
          if (made && session === made) showSealedState(made, docName);
        },
        onAborted: () => {
          if (gen === generation) dropSealed();
        },
      };
      try {
        made = await sealed.open({ docName, lineage: docLineage, inner: doc, hooks });
      } catch (error) {
        // The keys went, or the page could not be opened: nothing of it is shown
        console.warn('Failed to open an encrypted page:', error);
      }
    }
    if (gen !== generation) {
      // disconnect(), a newer connect() or a lock ran meanwhile
      if (made) await made.close();
      else doc.destroy();
      return;
    }
    isConnecting.value = false;
    if (!made) {
      doc.destroy();
      ydoc.value = null;
      return;
    }
    session = made;
    const canWrite = sealed.canWrite();
    if (canWrite !== null) made.setReadOnly(!canWrite);
    isLocalLoaded.value = true;
    syncProvider();
  }

  /** The state of an encrypted page, from its provider and from the work that waits here. */
  function showSealedState(open: EnvelopeSession, docName: string) {
    isSynced.value = open.synced;
    const unsynced = open.unsyncedCount;
    if (provider.value) setDocSyncState(docName, { unsynced: unsynced > 0 });
    // Held back or refused: the edits wait on this device
    else if (unsynced > 0) setDocSyncState(docName, { status: 'disconnected', unsynced: true });
    options.onUnsyncedChanges?.(unsynced);
    if (!open.synced || syncAnnounced) return;
    syncAnnounced = true;
    if (refusal === 'retried') refusal = 'none';
    options.sealed?.opened();
    options.onSynced?.();
  }

  /** The keys go now. When this returns, nothing of the page is used or shown any more. */
  function dropSealed() {
    generation++;
    session = null;
    detachProvider();
    providerLineage = null;
    if (currentDocumentName) removeDocSyncState(currentDocumentName);
    ydoc.value = null;
    isLocalLoaded.value = false;
    isConnecting.value = false;
  }

  /** The server closed the document of an encrypted page, and the socket is still open. */
  function onSealedClose(reason: string) {
    if (reason === 'update-or-reload') return;
    if (reason === 'access-denied') {
      detachProvider();
      options.onServerReset?.();
    } else if (isEntryRefusal(reason)) {
      onEntryRefused(reason);
    }
  }

  function onEntryRefused(reason: keyof typeof ENTRY_REFUSALS) {
    const open = session;
    const docName = currentDocumentName;
    if (!open || !docName) return;
    const mayRetry = reason === 'document-full' && refusal === 'none';
    refusal = mayRetry ? 'compacting' : 'final';
    detachProvider();
    // The refused entry is in the document: say so at once, not at the next change
    showSealedState(open, docName);
    if (!mayRetry) return options.sealed?.saveProblem(ENTRY_REFUSALS[reason]);
    open
      .compact()
      .catch((error: unknown) => {
        console.warn('Failed to make a full page smaller:', error);
        return false;
      })
      .then((smaller) => {
        if (session !== open) return;
        refusal = smaller ? 'retried' : 'final';
        if (!smaller) return options.sealed?.saveProblem(ENTRY_REFUSALS[reason]);
        providerLineage = null;
        syncProvider();
      });
  }

  /** A readable document may meet a provider only while the workspace is known to be readable. */
  const maySyncNow = () =>
    !!session || (openFormat === 'readable' && formatToOpen() === 'readable');

  const isRefused = () => !!session && (refusal === 'compacting' || refusal === 'final');

  /** Open or close the provider as the lineage says. The doc stays. */
  function syncProvider() {
    const docName = currentDocumentName;
    const doc = ydoc.value;
    if (!docName || !doc || !isLocalLoaded.value) return;
    const lineage = toValue(options.syncLineage) ?? null;
    if (lineage === providerLineage || isRefused()) return;
    detachProvider();
    providerLineage = null;
    // A new ask makes every older answer of the gate out of date
    gateRun += 1;
    if (!lineage || !maySyncNow()) return;
    const gate = options.gate;
    if (!gate) return attachProvider(docName, doc, lineage);
    const run = gateRun;
    const mine = generation;
    gate({ doc, docName, lineage })
      .then((open) => {
        // After the wait: the document, the history and the ask must still be the ones asked about
        const current =
          run === gateRun &&
          mine === generation &&
          ydoc.value === doc &&
          currentDocumentName === docName &&
          (toValue(options.syncLineage) ?? null) === lineage &&
          !provider.value;
        if (open && current) attachProvider(docName, doc, lineage);
      })
      .catch((error: unknown) => {
        // Held back: the owner of the gate asks again
        console.warn('The check before syncing failed, so the page does not sync yet:', error);
      });
  }

  /** Stop syncing now, and ask the gate again before syncing is allowed again. */
  function holdProvider() {
    if (!provider.value) return;
    detachProvider();
    providerLineage = null;
  }

  /** Ask the gate again for a provider that was held back or put on hold. */
  function retryGate() {
    syncProvider();
  }

  function attachProvider(docName: string, doc: Y.Doc, lineage: string) {
    const open = session;
    if (!maySyncNow()) {
      throw new Error('An encrypted page without its envelope document must not sync');
    }
    const [orgId, pageId] = docName.split('/');
    let connection: HocuspocusProvider | null = null;
    /** The provider of a page that closes still sends, but it is not the one that is shown. */
    const isShown = () => !open || (session === open && provider.value === connection);
    let providerSynced = false;
    syncAnnounced = false;
    providerLineage = lineage;
    isConnecting.value = true;
    connectionError.value = null;
    // Create Hocuspocus provider with token
    connection = new HocuspocusProvider({
      // The route has two parts; the lineage is part of the document name only
      url: getWebSocketUrl(docName),
      // The number comes from the cipher that seals the entries, and from nowhere else
      name: open
        ? envelopeDocumentName(orgId!, pageId!, lineage, open.keyEpoch)
        : `${docName}/${lineage}`,
      document: open?.envelope ?? doc,
      token: provideToken,
      // Connection handlers
      onStatus: ({ status }) => {
        if (!isShown()) return;
        setDocSyncState(docName, { status });
      },
      onUnsyncedChanges: ({ number }) => {
        if (open) return open.setProvider({ synced: providerSynced, unsynced: number });
        setDocSyncState(docName, { unsynced: number > 0 });
        options.onUnsyncedChanges?.(number);
      },
      onAuthenticated: ({ scope }) => {
        if (!isShown()) return;
        isReadOnly.value = scope === 'readonly';
      },
      onConnect: () => {
        if (!isShown()) return;
        isConnected.value = true;
        isConnecting.value = false;
        connectionError.value = null;
        options.onConnect?.();
      },
      onDisconnect: () => {
        providerSynced = false;
        open?.setProvider({ synced: false, unsynced: connection?.unsyncedChanges ?? 1 });
        if (!isShown()) return;
        isConnected.value = false;
        isSynced.value = false;
        options.onDisconnect?.();
      },
      onSynced: ({ state }) => {
        if (open) {
          providerSynced = state;
          return open.setProvider({ synced: state, unsynced: connection?.unsyncedChanges ?? 1 });
        }
        isSynced.value = state;
        if (state) {
          options.onSynced?.();
        }
      },
      onStateless: ({ payload }) => {
        if (isShown()) options.onStateless?.(payload);
      },
      onClose: ({ event }) => {
        if (event.code === 1000 && event.reason === 'Reset Connection') options.onServerReset?.();
        if (!isShown() || event.code !== 1000) return;
        if (open) onSealedClose(event.reason);
        // The workspace changed its format or its key: this document takes no more edits under
        // this name
        if (event.reason === 'update-or-reload') onNameRefused(event.reason);
      },
      onAuthenticationFailed: ({ reason }) => {
        if (!isShown()) return;
        isConnecting.value = false;
        if (reason === 'update-or-reload') return onNameRefused(reason);
        if (isGateRefusal(reason)) detachProvider();
        else connectionError.value = reason || 'Authentication failed';
        options.onAuthenticationFailed?.(reason);
      },
      onAwarenessUpdate: ({ states }) => {
        if (!isShown()) return;
        // Update connected users from awareness
        const users: CollaborationUser[] = [];
        states.forEach((state, clientId) => {
          if (state.user) {
            users.push({
              ...state.user,
              clientId,
            });
          }
        });
        connectedUsers.value = users;
      },
    });
    provider.value = connection;
    open?.setProvider({ synced: false, unsynced: 1 });
  }

  /**
   * The server takes nothing under the name of the open document any more. An encrypted page
   * is made for one key: when the workspace has another one, it is closed with its local copy,
   * which keeps the edits that were not sent, and opened again under the new name. Then the
   * owner reads the page again, as after any refusal.
   */
  function onNameRefused(reason: GateRefusal) {
    detachProvider();
    const open = session;
    const docName = currentDocumentName;
    const tell = () => options.onAuthenticationFailed?.(reason);
    if (!open || !docName || !options.sealed) return tell();
    options.sealed
      .keyChanged(docName, open.keyEpoch)
      .catch((error: unknown) => {
        console.warn('Failed to ask for the key of the workspace:', error);
        return false;
      })
      .then((changed) => {
        // Left, locked or opened again meanwhile
        if (session !== open) return;
        if (changed) {
          void disconnect();
          void connect();
        }
        tell();
      });
  }

  /** Stop syncing. A refused provider keeps its lineage until that changes. */
  function detachProvider() {
    if (!provider.value) return;
    const closing = provider.value;
    provider.value = null;
    if (currentDocumentName) removeDocSyncState(currentDocumentName);
    closing.destroy();
    session?.setProvider(null);
    isReadOnly.value = false;
    isConnected.value = false;
    isSynced.value = false;
    isConnecting.value = false;
    connectedUsers.value = [];
  }

  /**
   * Disconnect and clean up. The promise resolves when the local copy is saved and released,
   * so that a caller that deletes the copy next does not find it open.
   */
  function disconnect(): Promise<void> {
    generation++;
    const sealedClosed = disconnectSealed();
    detachProvider();
    providerLineage = null;
    let closing: Promise<void> = Promise.resolve();
    if (local) {
      // Writes pending local changes, then releases the database
      closing = local.destroy().catch((error: unknown) => {
        console.warn('Failed to save the local copy of the document:', error);
      });
      local = null;
    }
    if (ydoc.value) {
      ydoc.value.destroy();
      ydoc.value = null;
    }
    isLocalLoaded.value = false;
    sessionExpired.value = false;
    isConnecting.value = false;
    currentDocumentName = null;
    docLineage = null;
    return sealedClosed ?? closing;
  }

  /**
   * disconnect() for an encrypted page. The view lets go of it at once. The last edits are
   * still sealed and sent, so the provider and the documents end a moment later.
   */
  function disconnectSealed(): Promise<void> | null {
    options.sealed?.reset();
    refusal = 'none';
    const open = session;
    if (!open) return null;
    const last = provider.value;
    session = null;
    provider.value = null;
    if (currentDocumentName) removeDocSyncState(currentDocumentName);
    isReadOnly.value = false;
    isConnected.value = false;
    isSynced.value = false;
    connectedUsers.value = [];
    ydoc.value = null;
    return open.close(() => last?.destroy());
  }

  // Auto-connect when enabled or documentName changes
  watch(
    () => ({
      enabled: toValue(options.enabled) ?? true,
      documentName: toValue(options.documentName),
    }),
    ({ enabled: isEnabled, documentName: docName }) => {
      // If disabled, disconnect
      if (!isEnabled || !docName) {
        disconnect();
        return;
      }

      // If document name changed, reconnect
      if (docName !== currentDocumentName) {
        disconnect();
        connect();
      } else if (!ydoc.value) {
        // Not connected yet, connect now
        connect();
      }
    },
    { immediate: true }
  );

  watch(
    () => [toValue(options.syncLineage) ?? null, copyLineage()] as const,
    ([, lineage]) => {
      // A new history needs a document of its own. A lineage that goes away keeps the
      // document: the page is fetched again, and the same history comes back
      if (lineage && lineage !== docLineage && ydoc.value && currentDocumentName) {
        const wasEnabled = toValue(options.enabled) ?? true;
        disconnect();
        if (wasEnabled) void connect();
        return;
      }
      syncProvider();
    }
  );

  if (options.sealed) {
    const sealed = options.sealed;
    watch(sealed.canWrite, (canWrite) => {
      if (canWrite !== null) session?.setReadOnly(!canWrite);
    });
    watch(sealed.format, (format) => {
      // Null while a session is renewed: the open page stays as it is
      if (!format) return;
      if (currentDocumentName && openFormat === format) return syncProvider();
      if (currentDocumentName) void disconnect();
      void connect();
    });
  }

  // Cleanup on unmount
  onUnmounted(() => {
    disconnect();
  });

  return {
    // State
    isConnected,
    isSynced,
    isConnecting,
    connectionError,
    connectedUsers,
    isLocalLoaded,
    sessionExpired,
    isReadOnly,
    // Refs
    ydoc,
    provider,
    // Methods
    connect,
    disconnect,
    holdProvider,
    retryGate,
    nameRefused: onNameRefused,
  };
}
