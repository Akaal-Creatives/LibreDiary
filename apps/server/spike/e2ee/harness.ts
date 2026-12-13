/**
 * SPIKE (LD-19.1), never merged. A minimal real Hocuspocus 4.9 server with the format 2
 * checks, and helpers for clients. Not the product server: its store hook would wrap the
 * state in LDYE, and a grep on that blob would pass whether or not the bridge works.
 */
import { Server } from '@hocuspocus/server';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { EnvelopeBridge, type CompactionPolicy } from './bridge.js';
import { WorkspaceKey } from './envelope.js';
import { assertStoredDocIsEnvelopeOnly, checkSyncMessage, parseE2eeName } from './server-guard.js';

export const ORG = 'org1';

export interface SpikeServer {
  server: Server;
  url: string;
  /** Page.yjsState as the server would store it (no at-rest wrapping, on purpose). */
  stored: Map<string, Uint8Array>;
  refusals: string[];
  storeViolations: string[];
  /** Set false to show what a server with no guard stores (mutation check). */
  guard: { enabled: boolean };
  close(): Promise<void>;
}

export async function startServer(): Promise<SpikeServer> {
  const stored = new Map<string, Uint8Array>();
  const refusals: string[] = [];
  const storeViolations: string[] = [];
  const guard = { enabled: true };
  const server = new Server({
    port: 0,
    address: '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    debounce: 20,
    maxDebounce: 100,
    async onAuthenticate({ token, documentName, connectionConfig }) {
      try {
        parseE2eeName(documentName);
      } catch (error) {
        refusals.push(`auth:${(error as { reason: string }).reason}`);
        throw error;
      }
      const [, mode] = token.split(':');
      if (mode === 'ro') connectionConfig.readOnly = true;
      return { user: token };
    },
    async beforeSync({ type, payload }) {
      if (!guard.enabled) return;
      try {
        checkSyncMessage(type, payload);
      } catch (error) {
        refusals.push(`sync:${(error as Error).message}`);
        throw error;
      }
    },
    async onLoadDocument({ document, documentName }) {
      const bytes = stored.get(documentName);
      if (bytes) Y.applyUpdate(document, bytes);
      return document;
    },
    async onStoreDocument({ document, documentName }) {
      try {
        assertStoredDocIsEnvelopeOnly(document);
      } catch (error) {
        storeViolations.push((error as Error).message);
        if (guard.enabled) throw error;
      }
      stored.set(documentName, Y.encodeStateAsUpdate(document));
    },
  });
  await server.listen();
  const url = `ws://127.0.0.1:${server.address.port}`;
  return {
    server,
    url,
    stored,
    refusals,
    storeViolations,
    guard,
    close: () => server.destroy(),
  };
}

export const pageName = (page: string) => `${ORG}/${page}/lin1/e2ee2`;

export interface Client {
  outer: Y.Doc;
  inner: Y.Doc;
  bridge: EnvelopeBridge;
  provider: HocuspocusProvider;
  authFailed: string[];
  undecryptable: string[];
  /** Simulates going offline: the socket closes, the docs stay. */
  goOffline(): void;
  /** A new socket for the same docs (what a reconnect does). */
  goOnline(): void;
  destroy(): void;
}

export interface ClientOptions {
  key: Uint8Array | null;
  page?: string;
  name?: string;
  mode?: 'rw' | 'ro';
  outer?: Y.Doc;
  inner?: Y.Doc;
  batchMs?: number;
  compaction?: CompactionPolicy | null;
}

export async function connectClient(srv: SpikeServer, options: ClientOptions): Promise<Client> {
  const outer = options.outer ?? new Y.Doc();
  const inner = options.inner ?? new Y.Doc();
  const key = options.key ? await WorkspaceKey.import(ORG, options.key) : null;
  const undecryptable: string[] = [];
  const bridge = new EnvelopeBridge({
    outer,
    inner,
    key,
    batchMs: options.batchMs ?? 0,
    compaction: options.compaction ?? null,
    onUndecryptable: (id) => undecryptable.push(id),
  });
  const authFailed: string[] = [];
  const name = options.name ?? pageName(options.page ?? 'p1');
  // The ws package, so the jsdom environment (Tiptap test) does not swap the socket class.
  let socket: HocuspocusProviderWebsocket | null = null;
  const make = () => {
    socket = new HocuspocusProviderWebsocket({ url: srv.url, WebSocketPolyfill: WebSocket });
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name,
      document: outer,
      token: `user:${options.mode ?? 'rw'}`,
      onAuthenticationFailed: ({ reason }) => authFailed.push(reason),
    });
    // A shared socket does not attach the provider by itself.
    provider.attach();
    return provider;
  };
  const closeSocket = () => {
    client.provider.destroy();
    socket?.destroy();
  };
  const client: Client = {
    outer,
    inner,
    bridge,
    provider: make(),
    authFailed,
    undecryptable,
    goOffline() {
      closeSocket();
    },
    goOnline() {
      client.provider = make();
    },
    destroy() {
      bridge.destroy();
      closeSocket();
    },
  };
  return client;
}

export function randomKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** Plain text of the inner editor document, for comparisons. */
export function innerText(doc: Y.Doc): string {
  return doc.getXmlFragment('default').toString();
}

export function contains(haystack: Uint8Array, needle: string): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle, 'utf8'));
}
