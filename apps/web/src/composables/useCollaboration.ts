import { ref, shallowRef, onUnmounted, watch, toValue, type MaybeRefOrGetter } from 'vue';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import type { LocalDocPersistence } from '@/services/local-ydoc';
import { removeDocSyncState, setDocSyncState } from '@/services/doc-sync-state';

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

  // Initialize collaboration
  async function connect() {
    const docName = toValue(options.documentName);
    const isEnabled = toValue(options.enabled) ?? true;

    // Don't connect if disabled or no document name
    if (!isEnabled || !docName || ydoc.value) return;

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

  /** Open or close the provider as the lineage says. The doc stays. */
  function syncProvider() {
    const docName = currentDocumentName;
    const doc = ydoc.value;
    if (!docName || !doc || !isLocalLoaded.value) return;
    const lineage = toValue(options.syncLineage) ?? null;
    if (lineage === providerLineage) return;
    detachProvider();
    providerLineage = null;
    // A new ask makes every older answer of the gate out of date
    gateRun += 1;
    if (!lineage) return;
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
    providerLineage = lineage;
    isConnecting.value = true;
    connectionError.value = null;
    // Create Hocuspocus provider with token
    provider.value = new HocuspocusProvider({
      // The route has two parts; the lineage is part of the document name only
      url: getWebSocketUrl(docName),
      name: `${docName}/${lineage}`,
      document: doc,
      token: provideToken,
      // Connection handlers
      onStatus: ({ status }) => {
        setDocSyncState(docName, { status });
      },
      onUnsyncedChanges: ({ number }) => {
        setDocSyncState(docName, { unsynced: number > 0 });
        options.onUnsyncedChanges?.(number);
      },
      onAuthenticated: ({ scope }) => {
        isReadOnly.value = scope === 'readonly';
      },
      onConnect: () => {
        isConnected.value = true;
        isConnecting.value = false;
        connectionError.value = null;
        options.onConnect?.();
      },
      onDisconnect: () => {
        isConnected.value = false;
        isSynced.value = false;
        options.onDisconnect?.();
      },
      onSynced: ({ state }) => {
        isSynced.value = state;
        if (state) {
          options.onSynced?.();
        }
      },
      onStateless: ({ payload }) => options.onStateless?.(payload),
      onClose: ({ event }) => {
        if (event.code === 1000 && event.reason === 'Reset Connection') options.onServerReset?.();
      },
      onAuthenticationFailed: ({ reason }) => {
        isConnecting.value = false;
        if (isGateRefusal(reason)) detachProvider();
        else connectionError.value = reason || 'Authentication failed';
        options.onAuthenticationFailed?.(reason);
      },
      onAwarenessUpdate: ({ states }) => {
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
  }

  /** Stop syncing. A refused provider keeps its lineage until that changes. */
  function detachProvider() {
    if (!provider.value) return;
    const closing = provider.value;
    provider.value = null;
    if (currentDocumentName) removeDocSyncState(currentDocumentName);
    closing.destroy();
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
    return closing;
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
  };
}
