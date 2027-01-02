// Clients of an encrypted page that syncs, around a server that only relays, for tests.
import * as Y from 'yjs';
import { SyncEntryError, openSyncEntry, sealSyncEntry } from '@librediary/shared/crypto';
import { ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { EnvelopeBridge, type BridgeOptions, type BridgeProblem } from '@/services/e2ee-doc';
import { UnreadableEntryError, type EntryCipher } from '@/services/entry-cipher';
import { body, paragraph } from './yjs-pages';

const ORG = 'org-1';
export const KEY = new Uint8Array(32).fill(7);
export const OTHER_KEY = new Uint8Array(32).fill(8);

export function cipherOf(key: Uint8Array = KEY, keyEpoch = 1): EntryCipher {
  return {
    keyEpoch,
    seal: (kind, bytes) => sealSyncEntry(key, ORG, kind, bytes),
    open: (entry) =>
      openSyncEntry(key, ORG, entry).catch((error: unknown) => {
        throw error instanceof SyncEntryError ? new UnreadableEntryError(error) : error;
      }),
  };
}

export interface Client {
  envelope: Y.Doc;
  inner: Y.Doc;
  bridge: EnvelopeBridge;
  problems: BridgeProblem[];
  /** Entries that this client wrote. */
  written: () => number;
  connect(): void;
  disconnect(): void;
}

type ClientOptions = Partial<BridgeOptions> & { offline?: boolean };

/** Nothing is sealed or compacted by a timer, unless a test asks for it. */
const BY_HAND = { batchMs: 1e8, maxWaitMs: 1e8, compactEntries: 1e6, compactMinBytes: 1e9 };

export function relayServer() {
  const server = new Y.Doc();
  const clients: Client[] = [];

  function client({ offline = false, settings, ...options }: ClientOptions = {}): Client {
    const envelope = options.envelope ?? new Y.Doc();
    const inner = options.inner ?? new Y.Doc();
    const problems: BridgeProblem[] = [];
    let written = 0;
    const bridge = new EnvelopeBridge({
      cipher: cipherOf(),
      maxEntryBytes: 1e7,
      onProblem: (problem) => problems.push(problem),
      ...options,
      envelope,
      inner,
      settings: { ...BY_HAND, ...settings },
    });
    envelope.getArray(ENVELOPE_ARRAY).observe((event, { origin }) => {
      if (origin === bridge) written += event.changes.added.size;
    });
    const wire = Symbol('wire');
    const up = (update: Uint8Array, origin: unknown) => {
      if (origin !== wire) Y.applyUpdate(server, update, wire);
    };
    const down = (update: Uint8Array, origin: unknown) => {
      if (origin !== wire) Y.applyUpdate(envelope, update, wire);
    };
    const made: Client = {
      envelope,
      inner,
      bridge,
      problems,
      written: () => written,
      connect() {
        // The two sync steps of the provider
        Y.applyUpdate(server, Y.encodeStateAsUpdate(envelope, Y.encodeStateVector(server)), wire);
        Y.applyUpdate(envelope, Y.encodeStateAsUpdate(server, Y.encodeStateVector(envelope)), wire);
        envelope.on('update', up);
        server.on('update', down);
      },
      disconnect() {
        envelope.off('update', up);
        server.off('update', down);
      },
    };
    clients.push(made);
    if (!offline) made.connect();
    return made;
  }

  return {
    server,
    client,
    /** Seal every edit, and apply every entry, until nothing moves any more. */
    async settle(...some: Client[]) {
      const all = some.length > 0 ? some : clients;
      for (const { bridge } of all) await bridge.flush();
      for (const { bridge } of all) await bridge.whenApplied();
    },
    stopAll() {
      for (const made of clients.splice(0)) {
        made.disconnect();
        made.bridge.stop();
      }
    },
  };
}

export const entriesOf = (doc: Y.Doc) => doc.getArray<Uint8Array>(ENVELOPE_ARRAY);
export const write = (doc: Y.Doc, text: string) =>
  body(doc).insert(body(doc).length, [paragraph(text)]);
export const textOf = (doc: Y.Doc) => body(doc).toString();
export const holds = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text);
