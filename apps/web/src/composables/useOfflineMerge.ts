import { nextTick, ref, shallowRef } from 'vue';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import { getHTMLFromFragment } from '@tiptap/core';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/stores';
import { useToast } from '@/composables/useToast';
import { snapshotBeforeReplacing } from '@/services/live-snapshot';
import { putIntoPage } from '@/services/apply-blocks';
import {
  UnmergeableError,
  blockEntriesOfDocument,
  blockEntriesOfYjs,
  docFromState,
  type BlockEntry,
} from '@/services/content-merge';
import { finishHeld, keepCopyOnServer } from '@/services/held-copy';
import { markHeldCopy, unmarkHeldCopy } from '@/services/held-index';
import { readServerState } from '@/services/server-sync';
import type { EnvelopeSession } from '@/services/envelope-session';
import { copyLineage, syncFormatOf } from '@/services/sync-format';
import { FIRST_KEY_EPOCH } from '@/services/workspace-key';
import { envelopeDocumentName } from '@librediary/shared/utils';
import { removeLocalCopy } from '@/services/local-ydoc';
import {
  GAP_LIMIT_MS,
  clearGap,
  gapNeedsCheck,
  readGap,
  readHeldOffline,
  removeHeldOffline,
  writeBase,
  writeGap,
  writeHeldOffline,
  type Gap,
  type HeldOffline,
  type OfflineTarget,
} from '@/services/offline-base';
import { runGate, type GateOutcome } from '@/services/offline-gate';
import {
  applyDoubled,
  checkOfflineEdits,
  mergeMaps,
  type OfflineCheck,
} from '@/services/offline-merge';
import { localCopyOwner } from './localCopyOwner';
import { downloadHtml } from '@/utils/downloadHtml';
import { SessionExpiredError, type GateRefusal } from './useCollaboration';
import { workspaceKey } from './useWorkspaceCipher';
import type { HeldPromptModel, ViewOnlyCopy } from './useHeldCopies';

/** How long a document must be in sync, with nothing waiting to be sent, before its base is kept. */
export const BASE_DELAY_MS = 1_000;
/** How often a page that waits for the check asks again, besides the "online" event. */
export const RETRY_MS = 10_000;
/** How long the page takes no edits for one try to store the offline edits on the server. */
const STORE_LIMIT_MS = 15_000;
/** The most tries with no change of the document between them, before a new copy is stored. */
const MAX_QUIET_TRIES = 6;

export interface OfflineMergeDeps {
  pageId: () => string;
  /** The Yjs history of the page when it is live, else null: nothing here runs for a page that is not live. */
  lineage: () => string | null;
  ydoc: () => Y.Doc | null;
  editor: () => Editor | null;
  canEdit: () => boolean;
  isConnected: () => boolean;
  isSynced: () => boolean;
  /** How many changes the server has not confirmed yet. */
  unsyncedChanges: () => number;
  /** Stop the provider now. */
  hold: () => void;
  /** Ask the gate again. */
  retry: () => void;
  /** The server refused the name of the encrypted document when the gate read the page. */
  nameRefused?: (reason: GateRefusal) => void;
  /** Close the working document and its local copy. */
  close: () => Promise<void>;
  /** Open the working document again, from the server. */
  open: () => Promise<void>;
  /** The encrypted sync of the working document, or null when it syncs as it is. */
  session?: () => EnvelopeSession | null;
  /** Show or clear the banner that asks the member to sign in again. */
  sessionExpired: (expired: boolean) => void;
}

/** The page, the member and the workspace that one run works on, fixed when it starts. */
interface Run {
  pageId: string;
  orgId: string;
  userId: string;
  lineage: string;
  mine: number;
}

/** What one scan found: the copy, its base, and the editor of the page. */
interface Found {
  run: Run;
  target: OfflineTarget;
  device: Y.Doc;
  base: Y.Doc | null;
  editor: Editor;
}

/** A step that ended because the page was left or the scan was started again. */
class StaleRunError extends Error {
  constructor() {
    super('The step is over: the copy stays where it is');
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);

/**
 * What a live page does with the edits that a device made while it was disconnected.
 *
 * Before the provider meets the working document, a check reads the base, the device and the
 * server on documents of their own (services/offline-gate.ts). Edits in different places merge
 * with no question. When both sides changed one block, nothing is sent: the device copy is kept
 * on the device and on the server, the page opens from the server, and the member chooses in
 * the compare screen. The choices go into the page as one edit.
 */
export function useOfflineMerge(deps: OfflineMergeDeps) {
  const t = i18n.global.t;
  const authStore = useAuthStore();
  const prompts = shallowRef<HeldPromptModel[]>([]);
  const viewOnly = shallowRef<ViewOnlyCopy[]>([]);
  const waiting = ref(false);
  let generation = 0;
  let scanning = false;

  // The gap of the connection
  let tracked: { doc: Y.Doc; gap: Gap; target: OfflineTarget | null; listener: () => void } | null =
    null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  // The device copy last stored on the server for each page and lineage, by this window
  const storedOnServer = new Map<string, Uint8Array>();
  // The copies sent for each page and lineage, also those with no answer: see mayStore()
  const sentCopies = new Map<
    string,
    { bytes: Uint8Array; copies: number; seen: Uint8Array; quiet: number }
  >();
  /** The offline edits are stored now, so the page must take no edits. */
  const keeping = ref(false);
  /** Names the run that set `keeping`: no other run may end it. */
  let keeper: symbol | null = null;
  let holding = false;
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  let onlineListener: (() => void) | null = null;
  let deferredUntil = 0;
  // The merge that Yjs will do, to be checked and finished once the page has synced
  let pendingMerge: Extract<OfflineCheck, { kind: 'merged' }> | null = null;
  let baseTimer: ReturnType<typeof setTimeout> | null = null;
  const docs: Y.Doc[] = [];

  // ------------------------------------------------------------------ target

  async function targetOf(pageId: string, lineage: string): Promise<OfflineTarget | null> {
    const open = deps.session?.();
    const org = authStore.currentOrganization;
    const owner = await localCopyOwner();
    // Without the format of the workspace, nobody knows which copy is the right one
    if (!owner || !org) return null;
    if (syncFormatOf(org) !== 'envelope') return { ...owner, pageId, lineage };
    // The open page says which key its entries have. Without one: the key that would open it
    const keyEpoch = open?.keyEpoch ?? (await workspaceKey(org.id))?.keyEpoch;
    return keyEpoch ? { ...owner, pageId, lineage: copyLineage(lineage, keyEpoch) } : null;
  }

  /**
   * The state of the page on the server. An encrypted page is opened here: every comparison
   * below is of readable documents.
   */
  async function readServer(lineage: string, orgId: string | null, pageId: string) {
    const session = deps.session?.();
    if (!session) return readServerState(`${orgId}/${pageId}/${lineage}`);
    return session.openServer(
      await readServerState(envelopeDocumentName(orgId ?? '', pageId, lineage, session.keyEpoch))
    );
  }

  // -------------------------------------------------------------- retrying

  function stopRetry() {
    if (retryTimer) clearInterval(retryTimer);
    retryTimer = null;
    if (onlineListener) window.removeEventListener('online', onlineListener);
    onlineListener = null;
    waiting.value = false;
  }

  /** Ask the gate again when the network is back, and every few seconds. */
  function startRetry() {
    waiting.value = true;
    if (retryTimer) return;
    const again = () => deps.retry();
    retryTimer = setInterval(again, RETRY_MS);
    onlineListener = again;
    window.addEventListener('online', again);
  }

  // ------------------------------------------------------------------- gap

  function stopTracking(clear: boolean) {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = null;
    const was = tracked;
    tracked = null;
    if (!was) return;
    was.doc.off('update', was.listener);
    if (clear && was.target) {
      void clearGap(was.target).catch((error: unknown) =>
        console.warn('Failed to forget the gap of the connection:', error)
      );
    }
  }

  /**
   * The device is not connected: note it. After 30 seconds without a connection the provider
   * is stopped, so that every later attach passes the gate. A gap that was noted before a
   * reload is kept: an edit made while that gap is already longer than the limit stops the
   * provider at once, so that the edit waits for the check and is never sent unchecked.
   */
  function track(doc: Y.Doc, target: OfflineTarget | null, persisted: Gap | null) {
    if (tracked?.doc === doc) return;
    stopTracking(false);
    const gap: Gap = persisted ?? { since: Date.now(), edited: false };
    const listener = () => {
      if (!tracked) return;
      if (!tracked.gap.edited) {
        tracked.gap = { ...tracked.gap, edited: true };
        if (tracked.target) {
          void writeGap(tracked.target, tracked.gap).catch((error: unknown) =>
            console.warn('Failed to note the offline edit:', error)
          );
        }
      }
      if (!holding && !deps.isConnected() && gapNeedsCheck(tracked.gap, Date.now())) holdNow();
    };
    tracked = { doc, gap, target, listener };
    doc.on('update', listener);
    if (target && !persisted) {
      void writeGap(target, gap).catch((error: unknown) =>
        console.warn('Failed to note the loss of the connection:', error)
      );
    }
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (deps.isConnected() || deps.ydoc() !== doc) return;
      holdNow();
    }, GAP_LIMIT_MS);
  }

  /** Stop the provider until the gate has checked the offline edits. */
  function holdNow() {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = null;
    holding = true;
    deps.hold();
    startRetry();
  }

  /** The provider connected: the gap is over. */
  function connected() {
    holding = false;
    stopTracking(true);
    stopRetry();
  }

  /** The connection was lost. */
  function disconnected() {
    const doc = deps.ydoc();
    const lineage = deps.lineage();
    if (holding || !doc || !lineage) return;
    if (baseTimer) clearTimeout(baseTimer);
    baseTimer = null;
    const pageId = deps.pageId();
    void targetOf(pageId, lineage)
      .then(async (target) => {
        if (deps.ydoc() !== doc || deps.pageId() !== pageId || holding) return;
        track(doc, target, target ? await readGap(target) : null);
      })
      .catch((error: unknown) => console.warn('Failed to note the loss of the connection:', error));
  }

  // ------------------------------------------------------------------ gate

  /** Everything that must still be true after a wait, for the page and the member of the start. */
  function currentFor(
    doc: Y.Doc,
    pageId: string,
    orgId: string | null,
    userId: string | undefined
  ) {
    return () =>
      deps.ydoc() === doc &&
      deps.pageId() === pageId &&
      authStore.currentOrganizationId === orgId &&
      authStore.user?.id === userId;
  }

  async function keepOnServer(run: Run, doc: Y.Doc, options?: { timeoutMs: number }) {
    await keepCopyOnServer(run, { kind: 'device', doc }, options);
  }

  const copyName = ({ orgId, pageId, lineage }: OfflineTarget) => `${orgId}/${pageId}/${lineage}`;

  /**
   * Whether this state may become a copy on the server now. The server takes a small number of
   * copies of a page from each member, and with no more room the page could never sync. The
   * first try stores at once, and the same state again is no new copy. Any other state must
   * stay unchanged from one try to the next, and for more tries after each copy that was sent:
   * a member who types while the tries fail sends nothing.
   */
  function mayStore(name: string, bytes: Uint8Array): boolean {
    const sent = sentCopies.get(name);
    if (!sent || sameBytes(sent.bytes, bytes)) return true;
    if (!sameBytes(sent.seen, bytes)) {
      sent.seen = bytes;
      sent.quiet = 0;
      return false;
    }
    sent.quiet += 1;
    return sent.quiet >= Math.min(sent.copies, MAX_QUIET_TRIES);
  }

  /** Store the state on the server, unless this window did that before. */
  async function storeOnce(run: Run, name: string, doc: Y.Doc, bytes: Uint8Array) {
    const stored = storedOnServer.get(name);
    if (stored && sameBytes(stored, bytes)) return;
    const sent = sentCopies.get(name);
    if (!sent || !sameBytes(sent.bytes, bytes)) {
      sentCopies.set(name, { bytes, copies: (sent?.copies ?? 0) + 1, seen: bytes, quiet: 0 });
    }
    await keepOnServer(run, doc, { timeoutMs: STORE_LIMIT_MS });
    storedOnServer.set(name, bytes);
  }

  /**
   * The offline edits clash with the page: keep them, then open the page from the server. The
   * copy is verified on the device and confirmed by the server before the working document is
   * replaced. A step that fails stops the rest, and the document stays as it was. The page
   * takes no edits meanwhile: an edit would be in no copy, and the work would start again.
   */
  async function keepDevice(
    outcome: Extract<GateOutcome, { kind: 'keep-device' }>,
    target: OfflineTarget,
    doc: Y.Doc,
    current: () => boolean
  ): Promise<void> {
    const name = copyName(target);
    if (!mayStore(name, Y.encodeStateAsUpdate(doc))) return startRetry();
    const me = Symbol(name);
    keeper = me;
    keeping.value = true;
    try {
      // The editor becomes read-only with the next update of the view
      await nextTick();
      if (current()) await swapForServer(outcome, target, doc, current);
    } finally {
      if (keeper === me) endKeeping();
    }
  }

  function endKeeping() {
    keeper = null;
    keeping.value = false;
  }

  /** The steps of keepDevice(), on a document that takes no edits. */
  async function swapForServer(
    outcome: Extract<GateOutcome, { kind: 'keep-device' }>,
    target: OfflineTarget,
    doc: Y.Doc,
    current: () => boolean
  ): Promise<void> {
    const run: Run = {
      pageId: target.pageId,
      orgId: target.orgId,
      userId: target.userId,
      lineage: target.lineage,
      mine: generation,
    };
    const bytes = Y.encodeStateAsUpdate(doc);
    await writeHeldOffline(target, { device: bytes, base: outcome.base });
    const kept = await readHeldOffline(target);
    if (!kept || !sameBytes(kept.device, bytes)) throw new Error('The copy was not kept');
    await markHeldCopy(target.userId, target.orgId, target.pageId);
    // A retry after another window blocked the swap must not store the same copy again
    await storeOnce(run, copyName(target), doc, bytes);
    if (!current() || run.mine !== generation) return;
    // Something other than the editor changed the document: start again with it
    if (!sameBytes(Y.encodeStateAsUpdate(doc), bytes)) return startRetry();

    await openFromServer(target);
  }

  /** Replace the copy of this device by the page of the server. */
  async function openFromServer(target: OfflineTarget): Promise<void> {
    // A copy that the page does not use is not this one, and stays
    const ownCopy = deps.session?.()?.keepsCopy ?? true;
    await deps.close();
    const removed =
      !ownCopy ||
      (await removeLocalCopy({
        userId: target.userId,
        orgId: target.orgId,
        pageId: target.pageId,
        lineage: target.lineage,
        encrypted: !!target.cipher,
      }));
    if (removed) {
      // Kept, and the page goes on from the server: the next clash is a new one
      sentCopies.delete(copyName(target));
    } else {
      // The page is open in another window: its copy cannot be replaced yet
      useToast().info(t('offlineMerge.otherWindow'));
      deferredUntil = Date.now() + RETRY_MS;
    }
    await deps.open();
    if (!removed) startRetry();
  }

  /** The answer of the check, as a step of the gate. */
  async function decide(doc: Y.Doc, lineage: string): Promise<boolean> {
    const pageId = deps.pageId();
    const orgId = authStore.currentOrganizationId;
    const userId = authStore.user?.id;
    const current = currentFor(doc, pageId, orgId, userId);
    if (Date.now() < deferredUntil) {
      startRetry();
      return false;
    }
    const target = await targetOf(pageId, lineage);
    if (!current()) return false;
    // A locked workspace keeps no local copy, so a document that holds something is not ours to send
    if (!target) return doc.store.clients.size === 0;
    const outcome = await runGate({
      target,
      device: doc,
      schema: () => deps.editor()?.schema ?? null,
      holdsEntries: () => deps.session?.()?.hasEntries ?? false,
      readServer: () => readServer(lineage, orgId, pageId),
      now: Date.now(),
      isCurrent: current,
    });
    return current() && follow(outcome, target, doc, current);
  }

  /** Do what the answer of the gate says. True when the provider may meet the document. */
  async function follow(
    outcome: GateOutcome,
    target: OfflineTarget,
    doc: Y.Doc,
    current: () => boolean
  ): Promise<boolean> {
    switch (outcome.kind) {
      case 'attach':
        return attachChecked(outcome, target, doc, current);
      case 'wait':
        await waitForCheck(outcome, target);
        return false;
      case 'keep-device':
        await keepDevice(outcome, target, doc, current);
        return false;
      default: {
        const unknown: never = outcome;
        throw new Error(`Unknown outcome ${JSON.stringify(unknown)}`);
      }
    }
  }

  async function attachChecked(
    outcome: Extract<GateOutcome, { kind: 'attach' }>,
    target: OfflineTarget,
    doc: Y.Doc,
    current: () => boolean
  ): Promise<boolean> {
    pendingMerge = outcome.check ?? null;
    waiting.value = false;
    deps.sessionExpired(false);
    // The check is done: the 30 seconds count from now. The note of an older gap stays
    // until the connection is made
    const persisted = await readGap(target);
    if (!current()) return false;
    holding = false;
    stopTracking(false);
    track(doc, target, persisted);
    return true;
  }

  /** The check cannot run yet: it runs after the next sign-in, before the first send. */
  async function waitForCheck(
    outcome: Extract<GateOutcome, { kind: 'wait' }>,
    target: OfflineTarget
  ): Promise<void> {
    if (outcome.reason === 'offline') {
      if (outcome.error instanceof SessionExpiredError) deps.sessionExpired(true);
      // Trying again with the same key would go on for ever
      const { error } = outcome;
      const refusedName = error instanceof Error && error.message === 'update-or-reload';
      if (refusedName && deps.session?.()) return deps.nameRefused?.('update-or-reload');
      if (!(await readGap(target))) await writeGap(target, { since: Date.now(), edited: true });
    }
    startRetry();
  }

  /**
   * For useCollaboration's `gate`: may the provider meet this document? A failure holds the
   * provider back, and the check is tried again.
   */
  async function gate(request: { doc: Y.Doc; lineage: string }): Promise<boolean> {
    try {
      return await decide(request.doc, request.lineage);
    } catch (error) {
      console.warn('The check of the offline edits failed, so the page does not sync yet:', error);
      startRetry();
      return false;
    }
  }

  /** The editor is ready: a check that waited for its schema can run. */
  function editorReady() {
    if (waiting.value) deps.retry();
  }

  // ------------------------------------------------------------------ base

  /** The page has synced and nothing waits to be sent: keep this state as the base. */
  function maybeKeepBase() {
    if (baseTimer) clearTimeout(baseTimer);
    baseTimer = null;
    const doc = deps.ydoc();
    const lineage = deps.lineage();
    if (!doc || !lineage || !deps.isSynced() || deps.unsyncedChanges() !== 0 || holding) return;
    const pageId = deps.pageId();
    const orgId = authStore.currentOrganizationId;
    const userId = authStore.user?.id;
    baseTimer = setTimeout(() => {
      baseTimer = null;
      const stillSame =
        deps.ydoc() === doc &&
        deps.pageId() === pageId &&
        deps.lineage() === lineage &&
        authStore.currentOrganizationId === orgId &&
        authStore.user?.id === userId;
      if (!stillSame || !deps.isSynced() || deps.unsyncedChanges() !== 0) return;
      const state = Y.encodeStateAsUpdate(doc);
      const canEdit = deps.canEdit();
      void targetOf(pageId, lineage)
        .then(async (target) => {
          if (!target || deps.ydoc() !== doc) return;
          await writeBase(target, state, canEdit);
        })
        .catch((error: unknown) => console.warn('Failed to keep the base of the page:', error));
    }, BASE_DELAY_MS);
  }

  /** The page synced: finish a merge that Yjs did, and keep the base. */
  function synced() {
    const merge = pendingMerge;
    pendingMerge = null;
    const doc = deps.ydoc();
    if (merge && doc) {
      applyDoubled(doc, merge.doubled);
      verifyMerge(doc, merge);
    }
    maybeKeepBase();
  }

  /** In a development build: the blocks that Yjs made must be those of the block merge. */
  function verifyMerge(doc: Y.Doc, merge: Extract<OfflineCheck, { kind: 'merged' }>) {
    if (!import.meta.env.DEV) return;
    const schema = deps.editor()?.schema;
    if (!schema) return;
    try {
      const made = blockEntriesOfYjs(doc, schema).map((entry) => entry.key);
      const expected = merge.blocks.map((entry) => entry.key);
      if (made.length !== expected.length || made.some((key, index) => key !== expected[index])) {
        console.error('The merge of the offline edits differs from the merge by blocks', {
          made: made.length,
          expected: expected.length,
        });
      }
    } catch (error) {
      console.error('The merge of the offline edits could not be verified:', error);
    }
  }

  // ------------------------------------------------------------------ scan

  function assertCurrent(run: Run) {
    if (run.mine !== generation || deps.pageId() !== run.pageId) throw new StaleRunError();
  }

  /** The text of the device copy as a page of HTML, for a member who can only read the page. */
  function htmlOfDevice(device: Y.Doc, editor: Editor): string {
    const blocks = blockEntriesOfYjs(device, editor.schema);
    const node = editor.schema.nodeFromJSON({
      type: 'doc',
      content: blocks.map((block) => JSON.parse(block.json) as unknown),
    });
    return getHTMLFromFragment(node.content, editor.schema);
  }

  async function removeHeld(run: Run, target: OfflineTarget) {
    assertCurrent(run);
    await removeHeldOffline(target);
    await unmarkHeldCopy(run.userId, run.orgId, run.pageId);
  }

  /** The device copy is the only place of this text: the member may read it, and delete it. */
  function viewOnlyOf(
    run: Run,
    target: OfflineTarget,
    device: Y.Doc,
    editor: Editor
  ): ViewOnlyCopy {
    return {
      id: 'offline',
      download: () => downloadHtml(`${run.pageId}-my-copy.html`, htmlOfDevice(device, editor)),
      remove: async () => {
        await removeHeld(run, target);
        viewOnly.value = viewOnly.value.filter((item) => item.id !== 'offline');
      },
    };
  }

  /** The blocks of the page as they are in the editor now. */
  const liveBlocks = (editor: Editor) => blockEntriesOfDocument(editor.state.doc);

  /**
   * Put the chosen blocks and the maps of the device copy into the page, as one edit, after a
   * snapshot and a copy on the server. `put` changes the text of the editor and returns how
   * many places it could not find.
   */
  function finishInPage(
    run: Run,
    target: OfflineTarget,
    device: Y.Doc,
    base: Y.Doc | null,
    chosen: string[],
    put: (editor: Editor) => number
  ) {
    return finishHeld({
      keep: async () => {
        assertCurrent(run);
        await keepOnServer(run, device);
        const editor = deps.editor();
        if (editor) await snapshotBeforeReplacing(run.orgId, run.pageId, editor.state.doc, chosen);
      },
      change: () => {
        assertCurrent(run);
        const editor = deps.editor();
        const live = deps.ydoc();
        if (!editor || !live) throw new Error('The editor is gone: the copy stays on this device');
        const skipped = put(editor);
        const marks = mergeMaps(live, device, base);
        return { added: marks.changed, doubled: marks.doubled, skipped };
      },
      remove: () => removeHeld(run, target),
    });
  }

  function questionFor(
    run: Run,
    target: OfflineTarget,
    check: Extract<OfflineCheck, { kind: 'differences' }>,
    device: Y.Doc,
    base: Y.Doc | null
  ): HeldPromptModel {
    // The page as the editor held it when the member opened the screen: the places are found again in it
    let comparedAtOpen: string[] | null = null;
    return {
      id: 'offline',
      bannerText: t('offlineMerge.banner'),
      copyLabel: t('offlineMerge.mine'),
      pageLabel: t('offlineMerge.others'),
      copy: check.mine,
      notes: [t('offlineMerge.note')],
      pageNow: () => {
        const editor = deps.editor();
        comparedAtOpen = editor ? liveBlocks(editor).map((entry) => entry.key) : null;
        return check.others;
      },
      apply: async (chosen, _shown, originals) => {
        // The plan is made at the change, on the page as it is then: others may have typed meanwhile
        const counts = await finishInPage(run, target, device, base, chosen, (editor) => {
          if (comparedAtOpen === null) throw new Error('The compare screen was never opened');
          return putIntoPage(editor, comparedAtOpen, chosen, originals);
        });
        if (counts.skipped === 0) {
          useToast().success(t('heldCopy.done'));
          // The offline copy is the only question of this page
          prompts.value = [];
          return { done: true };
        }
        return {
          done: false,
          message: t('heldCopy.skipped', { count: counts.skipped }, counts.skipped),
        };
      },
    };
  }

  /** A result that needs no question: the blocks go into the page, then the copy may leave. */
  async function applyClean(
    run: Run,
    target: OfflineTarget,
    result: BlockEntry[],
    device: Y.Doc,
    base: Y.Doc | null,
    editor: Editor
  ) {
    const compared = liveBlocks(editor).map((entry) => entry.key);
    const keys = result.map((entry) => entry.key);
    const originals = new Map<string, string>();
    for (const entry of [...result, ...liveBlocks(editor)]) originals.set(entry.key, entry.json);
    const counts = await finishInPage(run, target, device, base, keys, (current) => {
      if (current !== editor) throw new Error('The editor is gone: the copy stays on this device');
      return putIntoPage(editor, compared, keys, originals);
    });
    if (counts.skipped === 0) useToast().info(t('offlineMerge.added'));
    else useToast().info(t('heldCopy.skipped', { count: counts.skipped }, counts.skipped));
  }

  /** The held copies on detached documents, destroyed when the results are reset. */
  function detachedDocs(held: HeldOffline, live: Y.Doc) {
    const device = docFromState(held.device);
    docs.push(device);
    const base = held.base ? docFromState(held.base) : null;
    if (base) docs.push(base);
    // The page as the server holds it: the working document is the state of the server
    const server = new Y.Doc();
    docs.push(server);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(live));
    return { device, base, server };
  }

  /** Names of a copy that was kept before the workspace changed its key, or its format. */
  function olderNames(present: string, lineage: string): string[] {
    const names: string[] = [];
    const keyEpoch = deps.session?.()?.keyEpoch ?? FIRST_KEY_EPOCH;
    for (let number = keyEpoch - 1; number >= FIRST_KEY_EPOCH; number--) {
      names.push(copyLineage(lineage, number));
    }
    return present === lineage ? names : [...names, lineage];
  }

  async function scanRun(run: Run, own: OfflineTarget, editor: Editor) {
    let target = own;
    let held = await readHeldOffline(target);
    for (const older of olderNames(own.lineage, run.lineage)) {
      if (held) break;
      target = { ...own, lineage: older };
      held = await readHeldOffline(target);
    }
    assertCurrent(run);
    const live = deps.ydoc();
    if (!held || !live) return;
    await markHeldCopy(run.userId, run.orgId, run.pageId);
    const { device, base, server } = detachedDocs(held, live);
    const found = checkOfflineEdits({ device, server, base, schema: editor.schema });
    const lacksPart = deps.session?.()?.complete === false;
    const check = lacksPart ? asQuestion(found, device, server, editor) : found;
    return settle({ run, target, device, base, editor }, check);
  }

  /**
   * A part of the page did not open, so "nothing clashes" is no answer: the member compares
   * the two, and decides.
   */
  function asQuestion(
    check: OfflineCheck,
    device: Y.Doc,
    page: Y.Doc,
    editor: Editor
  ): OfflineCheck {
    if (check.kind !== 'send' && check.kind !== 'merged') return check;
    const mine = blockEntriesOfYjs(device, editor.schema);
    const others = blockEntriesOfYjs(page, editor.schema);
    const chunks = [{ kind: 'difference' as const, base: [], mine, other: others }];
    return { kind: 'differences', basis: 'none', chunks, mine, others, doubled: [] };
  }

  function settle(found: Found, check: OfflineCheck): Promise<void> | undefined {
    switch (check.kind) {
      case 'receive':
        // The page holds every change of the copy already
        return removeHeld(found.run, found.target);
      case 'unreadable':
        useToast().info(t('offlineMerge.unreadable'));
        return undefined;
      case 'send':
      case 'merged':
      case 'differences':
        if (!deps.canEdit()) {
          viewOnly.value = [viewOnlyOf(found.run, found.target, found.device, found.editor)];
          return undefined;
        }
        return offer(found, check);
      default: {
        const unknown: never = check;
        throw new Error(`Unknown check ${JSON.stringify(unknown)}`);
      }
    }
  }

  /** A member who can edit: apply a clean result, or ask about the differences. */
  function offer(
    found: Found,
    check: Extract<OfflineCheck, { kind: 'send' | 'merged' | 'differences' }>
  ): Promise<void> | undefined {
    const { run, target, device, base, editor } = found;
    if (check.kind === 'differences') {
      prompts.value = [questionFor(run, target, check, device, base)];
      return undefined;
    }
    const result =
      check.kind === 'merged' ? check.blocks : blockEntriesOfYjs(device, editor.schema);
    return applyClean(run, target, result, device, base, editor);
  }

  /**
   * Look for a held offline copy of the live page, once the page has synced and its editor is
   * ready, and ask or apply. A copy that cannot be read stays on the device.
   */
  async function scan(): Promise<void> {
    const editor = deps.editor();
    const lineage = deps.lineage();
    const pageId = deps.pageId();
    if (!editor || !lineage || scanning) return;
    const target = await targetOf(pageId, lineage);
    if (!target || deps.pageId() !== pageId || deps.editor() !== editor) return;
    resetResults();
    const run: Run = {
      pageId,
      orgId: target.orgId,
      userId: target.userId,
      lineage,
      mine: generation,
    };
    scanning = true;
    try {
      await scanRun(run, target, editor);
    } catch (error) {
      warnScanFailed(error);
    } finally {
      scanning = false;
    }
  }

  function warnScanFailed(error: unknown) {
    if (error instanceof StaleRunError) return;
    if (error instanceof UnmergeableError) {
      console.warn('A held copy cannot be compared and stays on this device:', error);
      return;
    }
    console.warn('A held copy was not handled and stays on this device:', error);
  }

  function resetResults() {
    generation += 1;
    for (const doc of docs.splice(0)) doc.destroy();
    prompts.value = [];
    viewOnly.value = [];
  }

  /** The page was left: forget every question and timer of it. The notes on the device stay. */
  function reset() {
    resetResults();
    stopTracking(false);
    stopRetry();
    endKeeping();
    holding = false;
    deferredUntil = 0;
    pendingMerge = null;
    scanning = false;
    if (baseTimer) clearTimeout(baseTimer);
    baseTimer = null;
  }

  /** The keys went: keep no readable copy of a page in memory either. */
  function forget() {
    reset();
    storedOnServer.clear();
    sentCopies.clear();
  }

  return {
    forget,
    prompts,
    viewOnly,
    waiting,
    keeping,
    gate,
    connected,
    disconnected,
    synced,
    maybeKeepBase,
    editorReady,
    scan,
    reset,
  };
}
