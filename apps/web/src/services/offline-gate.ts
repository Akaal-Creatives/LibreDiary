/**
 * The decision before a live page syncs: may the provider meet the working document, or did
 * the device edit the page offline in a way that needs a look first? It reads the base and
 * the gap of the device, and (only when needed) the state of the server on a document of its
 * own. It sends nothing: the answer `attach` is the only one that lets the provider start.
 *
 * Live typing by two members who are both online is no case for it. A gap of 30 seconds or
 * less is not one either (D-26): Yjs merges it as it always did.
 */
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { containsState, checkOfflineEdits, type OfflineCheck } from './offline-merge';
import { gapNeedsCheck, readBase, readGap, type OfflineTarget } from './offline-base';

export type AttachReason = 'empty' | 'no-edits' | 'short-gap' | 'receive' | 'send' | 'merged';
export type KeepReason = 'differences' | 'unreadable' | 'view-only';

export type GateOutcome =
  | { kind: 'attach'; reason: AttachReason; check?: Extract<OfflineCheck, { kind: 'merged' }> }
  | {
      kind: 'keep-device';
      reason: KeepReason;
      /** The base that the check used, or null. */
      base: Uint8Array | null;
    }
  | { kind: 'wait'; reason: 'offline' | 'no-editor' | 'stale'; error?: unknown };

/** The page as the server holds it. */
export interface ServerPage {
  doc: Y.Doc;
  readOnly: boolean;
  /**
   * False for an encrypted page with a part that did not open: `doc` lacks it. What is in `doc`
   * is proven to be on the server; that something is missing in it proves nothing.
   */
  complete?: boolean;
  /** True for an encrypted page when the server has every entry of this device. */
  holdsDevice?: boolean;
}

export interface GateInput {
  target: OfflineTarget;
  /** The working document, with the state of the device. It is only read. */
  device: Y.Doc;
  /** The schema of the editor, or null while there is no editor yet. */
  schema: () => Schema | null;
  /**
   * Sealed entries that the device holds and could send, also when none of them is readable in
   * `device`. Absent: `device` is what the device sends.
   */
  holdsEntries?: () => boolean;
  /** The state of the server on a new document, which this function destroys. */
  readServer: () => Promise<ServerPage>;
  now: number;
  /** False when the page, the history or the document changed during a wait. */
  isCurrent: () => boolean;
}

const isEmpty = (doc: Y.Doc) => doc.store.clients.size === 0;

async function baseDocOf(
  target: OfflineTarget
): Promise<{ doc: Y.Doc | null; bytes: Uint8Array | null }> {
  const bytes = await readBase(target);
  if (!bytes) return { doc: null, bytes: null };
  // Only read for what it contains. The blocks of it are read, and refused if they cannot be,
  // by the check itself
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bytes);
  return { doc, bytes };
}

const serverHoldsDevice = (server: ServerPage, device: Y.Doc) =>
  server.holdsDevice === true || containsState(server.doc, device);

/** The step after the server was read. */
function decide(
  input: GateInput,
  server: ServerPage,
  base: { doc: Y.Doc | null; bytes: Uint8Array | null }
): GateOutcome {
  const { device } = input;
  if (serverHoldsDevice(server, device)) return { kind: 'attach', reason: 'receive' };
  // A member who may only read cannot send: the offline edits are kept, not sent
  if (server.readOnly) return { kind: 'keep-device', reason: 'view-only', base: base.bytes };
  // No comparison with a page that lacks a part: the member decides
  if (server.complete === false) {
    return { kind: 'keep-device', reason: 'unreadable', base: base.bytes };
  }
  if (containsState(device, server.doc)) return { kind: 'attach', reason: 'send' };
  const schema = input.schema();
  if (!schema) return { kind: 'wait', reason: 'no-editor' };
  const check = checkOfflineEdits({ device, server: server.doc, base: base.doc, schema });
  return outcomeOf(check, base.bytes);
}

/** The answer of the gate for the answer of the check. */
function outcomeOf(check: OfflineCheck, base: Uint8Array | null): GateOutcome {
  switch (check.kind) {
    case 'receive':
      return { kind: 'attach', reason: 'receive' };
    case 'send':
      return { kind: 'attach', reason: 'send' };
    case 'merged':
      return { kind: 'attach', reason: 'merged', check };
    case 'differences':
      return { kind: 'keep-device', reason: 'differences', base };
    case 'unreadable':
      return { kind: 'keep-device', reason: 'unreadable', base };
    default: {
      const unknown: never = check;
      throw new Error(`Unknown check ${JSON.stringify(unknown)}`);
    }
  }
}

export async function runGate(input: GateInput): Promise<GateOutcome> {
  const { target, device } = input;
  const stale: GateOutcome = { kind: 'wait', reason: 'stale' };
  if (isEmpty(device) && !input.holdsEntries?.()) return { kind: 'attach', reason: 'empty' };

  const base = await baseDocOf(target);
  try {
    if (!input.isCurrent()) return stale;
    // The base is part of the device when nothing was edited since the last sync
    if (base.doc && containsState(base.doc, device)) return { kind: 'attach', reason: 'no-edits' };
    if (base.doc && !gapNeedsCheck(await readGap(target), input.now)) {
      return input.isCurrent() ? { kind: 'attach', reason: 'short-gap' } : stale;
    }
    if (!input.isCurrent()) return stale;

    let server: ServerPage;
    try {
      server = await input.readServer();
    } catch (error) {
      return input.isCurrent() ? { kind: 'wait', reason: 'offline', error } : stale;
    }
    try {
      return input.isCurrent() ? decide(input, server, base) : stale;
    } finally {
      server.doc.destroy();
    }
  } finally {
    base.doc?.destroy();
  }
}

/**
 * Whether a kept page may be refreshed from the server in the background, with no page open:
 * the copy holds nothing that the server lacks, or the server holds nothing that the copy
 * lacks. Otherwise the refresh must not send the copy. The page asks when it is opened.
 */
export async function checkKeptPage(
  input: Pick<GateInput, 'target' | 'device' | 'holdsEntries' | 'readServer'>
): Promise<'refresh' | 'skip'> {
  const { device } = input;
  if (isEmpty(device) && !input.holdsEntries?.()) return 'refresh';
  const base = await baseDocOf(input.target);
  try {
    if (base.doc && containsState(base.doc, device)) return 'refresh';
    const server = await input.readServer();
    try {
      if (serverHoldsDevice(server, device)) return 'refresh';
      // A member who may only read sends nothing, whatever the copy holds
      if (server.readOnly || server.complete === false) return 'skip';
      return containsState(device, server.doc) ? 'refresh' : 'skip';
    } finally {
      server.doc.destroy();
    }
  } finally {
    base.doc?.destroy();
  }
}
