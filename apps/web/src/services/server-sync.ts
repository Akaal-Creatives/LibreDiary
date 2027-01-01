/**
 * Read the state of a live page from the server, on a document of its own. The provider is
 * a throwaway: it reads, and it is destroyed. It is never attached to a working document,
 * so nothing that a device holds is sent. (The content-state route does not serve a live
 * page, and a second provider on an empty document sends no change: both were proved in the
 * spike of phase 26.)
 */
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { getWebSocketUrl, getWsToken } from '@/composables/useCollaboration';

/** How long a read may wait for the server sync. */
const SYNC_TIMEOUT_MS = 20_000;

export interface ServerSync {
  /** The server accepted this member for reading only: their changes would be refused. */
  readOnly: boolean;
}

/**
 * Connect to the server once, wait for the first full sync, then disconnect. Whatever `doc`
 * holds is sent to the server too: use it for a document that holds nothing of its own, or
 * for a copy that is meant to be sent. With `confirm`, the server must also have taken what
 * was sent: a refusal, which closes the document, ends the sync with an error.
 */
export function syncFromServer(
  doc: Y.Doc,
  docName: string,
  timeoutMs: number = SYNC_TIMEOUT_MS,
  { confirm = false }: { confirm?: boolean } = {}
): Promise<ServerSync> {
  // The route of the socket has no lineage
  const path = docName.split('/', 2).join('/');
  return new Promise((resolve, reject) => {
    let settled = false;
    let readOnly = false;
    let synced = false;
    let unsynced = 1;
    const check = () => {
      if (synced && (!confirm || unsynced === 0)) finish();
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      provider.destroy();
      if (error) reject(error);
      else resolve({ readOnly });
    };
    const timer = setTimeout(() => finish(new Error(`Read of ${docName} timed out`)), timeoutMs);
    const provider = new HocuspocusProvider({
      url: getWebSocketUrl(path),
      name: docName,
      document: doc,
      // An expired session ends the read with its own error, so that the page can show the banner
      token: async () => {
        try {
          return (await getWsToken()) ?? '';
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
      },
      onAuthenticated: ({ scope }) => {
        readOnly = scope === 'readonly';
      },
      onSynced: ({ state }) => {
        synced = state;
        check();
      },
      ...(confirm && {
        onUnsyncedChanges: ({ number }: { number: number }) => {
          unsynced = number;
          check();
        },
        onClose: ({ event }: { event: { code: number; reason: string } }) => {
          // The server closed the document. A lost connection has another code, and comes back
          if (event.code === 1000) finish(new Error(event.reason || 'The server closed the page'));
        },
      }),
      onAuthenticationFailed: ({ reason }) => finish(new Error(reason || 'Authentication failed')),
    });
  });
}

/** The state of the page on the server, on a new document. The caller destroys it. */
export async function readServerState(docName: string): Promise<{ doc: Y.Doc; readOnly: boolean }> {
  const doc = new Y.Doc();
  try {
    const { readOnly } = await syncFromServer(doc, docName);
    return { doc, readOnly };
  } catch (error) {
    doc.destroy();
    throw error;
  }
}
