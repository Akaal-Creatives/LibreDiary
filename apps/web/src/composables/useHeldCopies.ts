import { ref, shallowRef } from 'vue';
import type * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import { getHTMLFromFragment } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/stores';
import { useToast } from '@/composables/useToast';
import { snapshotBeforeReplacing } from '@/services/live-snapshot';
import { pagesService } from '@/services/pages.service';
import {
  UnmergeableError,
  blockEntriesOfDocument,
  blockEntriesOfYjs,
  type BlockEntry,
} from '@/services/content-merge';
import { applyBlockEdits, planBlockEdits } from '@/services/apply-blocks';
import {
  analyseHeld,
  buildSavedCopy,
  deviceLabel,
  finishHeld,
  type FinishCounts,
  type HeldAnalysis,
  type HeldSource,
} from '@/services/held-copy';
import { markHeldCopy, unmarkHeldCopy } from '@/services/held-index';
import { listPageDrafts, removePageDraft } from '@/services/page-body';
import { uniteDocs } from '@/services/unite-maps';
import type { Shortcut } from '@/services/compare-blocks';
import type { PromptAnswer } from '@/components/CopyPrompt.vue';
import { currentWorkspaceKey } from './useWorkspaceCipher';
import { heldDraftTarget } from './useHeldPageText';
import { useDeviceCopy } from './useDeviceCopy';
import { downloadHtml } from '@/utils/downloadHtml';

export interface HeldPromptModel {
  id: string;
  bannerText: string;
  copyLabel: string;
  copy: BlockEntry[];
  notes: string[];
  omitShortcut?: Shortcut;
  /** What the member sees as the name of the page, when it is not "The page now". */
  pageLabel?: string;
  /** The blocks to compare the copy with, when they are not the blocks of the editor. */
  pageNow?: () => BlockEntry[];
  apply: (
    chosen: string[],
    compared: string[],
    originals: ReadonlyMap<string, string>
  ) => Promise<PromptAnswer>;
}

/** A held copy that a member who cannot edit still has: it is safe, and can be downloaded. */
export interface ViewOnlyCopy {
  id: string;
  download: () => void;
  remove: () => Promise<void>;
}

export interface HeldCopiesDeps {
  pageId: () => string;
  editor: () => Editor | null;
  /** The live document: only its annotation maps are written to. */
  liveDoc: () => Y.Doc | null;
  /** The contentRevision of the page now. */
  revision: () => number;
  canEdit: () => boolean;
}

/** A step of a scan that ended, because the page was left or the copies were read again. */
class StaleRunError extends Error {
  constructor() {
    super('The scan is over: the copy stays where it is');
  }
}

/**
 * What one scan works on, fixed when it starts. A step that follows a wait uses these, never the
 * page that is open by then, so that a copy of one page is never kept, applied or deleted under
 * another.
 */
interface Run {
  pageId: string;
  orgId: string;
  userId: string | undefined;
  mine: number;
}

/** The questions and notices that the held copies of one scan lead to. */
interface Found {
  prompts: HeldPromptModel[];
  viewOnly: ViewOnlyCopy[];
}

/** The copy as a page of HTML, for a member who can only read the page. */
function htmlOf(source: HeldSource, schema: Schema): string {
  if (source.kind === 'draft') return source.html;
  const blocks = blockEntriesOfYjs(source.doc, schema);
  const node = schema.nodeFromJSON({
    type: 'doc',
    content: blocks.map((block) => JSON.parse(block.json) as unknown),
  });
  return getHTMLFromFragment(node.content, schema);
}

/**
 * What a live page does with the text and marks that only this device holds: a copy made before
 * the page was live, and drafts that the server never took. Each one that holds something new
 * is kept on the server first, and then offered to the member in the compare screen. The result
 * goes into the live document as ordinary edits.
 */
export function useHeldCopies(deps: HeldCopiesDeps) {
  const t = i18n.global.t;
  const authStore = useAuthStore();
  const deviceCopy = useDeviceCopy();
  const prompts = shallowRef<HeldPromptModel[]>([]);
  const viewOnly = shallowRef<ViewOnlyCopy[]>([]);
  const busy = ref(false);
  let docs: Y.Doc[] = [];
  let generation = 0;

  function reset() {
    generation += 1;
    for (const doc of docs) doc.destroy();
    docs = [];
    prompts.value = [];
    viewOnly.value = [];
    busy.value = false;
  }

  /** The scan is over when the page was left, or the copies were read again. */
  function assertCurrent(run: Run): void {
    if (run.mine !== generation || deps.pageId() !== run.pageId) throw new StaleRunError();
  }

  async function removeSource(run: Run, source: HeldSource) {
    assertCurrent(run);
    const { pageId, userId, orgId } = run;
    if (source.kind === 'draft') {
      const target = heldDraftTarget(pageId);
      if (target) await removePageDraft(target, source.id);
      return;
    }
    // A copy that another tab has open stays, and stays listed
    const removed = await deviceCopy.removeOld(pageId);
    if (removed && userId && orgId) await unmarkHeldCopy(userId, orgId, pageId);
  }

  async function keepOnServer(run: Run, source: HeldSource) {
    assertCurrent(run);
    const request = await buildSavedCopy(
      source,
      await currentWorkspaceKey(),
      deviceLabel(navigator.userAgent, new Date())
    );
    if (!request) throw new Error('The workspace is locked');
    // The copy may have been destroyed by a new scan while the key was read
    assertCurrent(run);
    await pagesService.storeDeviceCopy(run.orgId, run.pageId, request);
    assertCurrent(run);
  }

  /** The text of the page as blocks, from the live editor document. */
  function pageNow(editor: Editor): BlockEntry[] {
    return blockEntriesOfDocument(editor.state.doc);
  }

  function say(counts: FinishCounts, isDevice: boolean): string | undefined {
    if (counts.skipped > 0) return t('heldCopy.skipped', { count: counts.skipped }, counts.skipped);
    if (isDevice && counts.added > 0) {
      const lines = [t('heldCopy.marksAdded', { count: counts.added }, counts.added)];
      if (counts.doubled > 0) {
        lines.push(t('heldCopy.marksDoubled', { count: counts.doubled }, counts.doubled));
      }
      return lines.join(' ');
    }
    return undefined;
  }

  function promptFor(run: Run, analysis: HeldAnalysis): HeldPromptModel {
    const { source } = analysis;
    const isDevice = source.kind === 'device';
    const notes: string[] = [];
    if (analysis.partial) notes.push(t('heldCopy.partialNote'));
    return {
      id: source.kind === 'draft' ? `draft-${source.id}` : 'device',
      bannerText: t(isDevice ? 'heldCopy.bannerDevice' : 'heldCopy.bannerDraft'),
      copyLabel: t('heldCopy.onThisDevice'),
      copy: analysis.entries,
      notes,
      // A copy made on a blank editor is often a part: keeping all of it would remove the page
      ...(analysis.partial && { omitShortcut: 'second' as const }),
      apply: async (chosen, compared, originals) => {
        const counts = await finishHeld({
          keep: async () => {
            await keepOnServer(run, source);
            // Text that the choice replaces stays in a saved version of the page
            const live = deps.editor();
            if (live) await snapshotBeforeReplacing(run.orgId, run.pageId, live.state.doc, chosen);
          },
          change: () => {
            assertCurrent(run);
            // The plan is made now, on the page as it is now: a member may have typed while the
            // copy was on its way to the server
            const live = deps.editor();
            if (!live) throw new Error('The editor is gone: the copy stays on this device');
            const plan = planBlockEdits(live.state.doc, compared, chosen, originals, live.schema);
            if (plan.ops.length > 0) live.view.dispatch(applyBlockEdits(live.state.tr, plan));
            // The text must be in the page before the copy may leave this device
            const held = new Set(blockEntriesOfDocument(live.state.doc).map((e) => e.key));
            const missing = plan.skipped === 0 && chosen.some((key) => !held.has(key));
            const ydoc = deps.liveDoc();
            const marks =
              source.kind === 'device' && ydoc
                ? uniteDocs(ydoc, source.doc)
                : { added: 0, doubled: 0 };
            return { ...marks, skipped: plan.skipped + (missing ? 1 : 0) };
          },
          remove: () => removeSource(run, source),
        });
        if (counts.skipped === 0) {
          useToast().success(t('heldCopy.done'));
          prompts.value = prompts.value.filter(
            (item) => item.id !== (source.kind === 'draft' ? `draft-${source.id}` : 'device')
          );
        }
        return { done: counts.skipped === 0, message: say(counts, isDevice) };
      },
    };
  }

  /** Marks only, or text that is in the page already: no question to ask. */
  async function settleQuietly(run: Run, analysis: HeldAnalysis) {
    const { source } = analysis;
    if (analysis.nothingNew) return removeSource(run, source);
    const live = deps.liveDoc();
    const counts = await finishHeld({
      keep: () => keepOnServer(run, source),
      change: () => {
        assertCurrent(run);
        return source.kind === 'device' && live
          ? { ...uniteDocs(live, source.doc), skipped: 0 }
          : { added: 0, doubled: 0, skipped: 0 };
      },
      remove: () => removeSource(run, source),
    });
    const line = say(counts, true);
    if (line) useToast().info(line);
  }

  async function sourcesOf(run: Run): Promise<HeldSource[]> {
    const { pageId } = run;
    const found: HeldSource[] = [];
    const doc = await deviceCopy.readOld(pageId);
    if (doc) {
      docs.push(doc);
      found.push({ kind: 'device', doc });
    }
    const target = heldDraftTarget(pageId);
    if (target) {
      for (const draft of await listPageDrafts(target)) {
        found.push({ kind: 'draft', id: draft.id, html: draft.html, revision: draft.revision });
      }
    }
    return found;
  }

  /**
   * One held copy: nothing new goes with no question, a member who cannot edit gets a notice,
   * marks alone are united, and text that is not in the page becomes a question. Anything that
   * needs the server is kept there first. A copy that cannot be read stays where it is.
   */
  async function handleSource(
    run: Run,
    source: HeldSource,
    editor: Editor,
    found: Found
  ): Promise<void> {
    const schema = editor.schema;
    let analysis: HeldAnalysis;
    try {
      analysis = analyseHeld(source, schema, pageNow(editor), deps.revision());
    } catch (error) {
      if (!(error instanceof UnmergeableError)) throw error;
      console.warn('A held copy cannot be compared and stays on this device:', error);
      return;
    }
    try {
      if (analysis.nothingNew) await removeSource(run, source);
      else if (!deps.canEdit()) found.viewOnly.push(viewOnlyOf(run, analysis, schema));
      else if (analysis.textNothingNew) await settleQuietly(run, analysis);
      else {
        await keepOnServer(run, source);
        found.prompts.push(promptFor(run, analysis));
      }
    } catch (error) {
      // The page was left: nothing more is done with this copy, and it stays on this device
      if (error instanceof StaleRunError) return;
      // Offline, or the server refused: the copy stays on this device, and the next visit tries again
      console.warn('A held copy was not handled and stays on this device:', error);
    }
    await rememberDevice(run, source, analysis);
  }

  /** Handle each held copy of the run, and show what they lead to unless the run is over. */
  async function scanRun(run: Run, editor: Editor) {
    const found: Found = { prompts: [], viewOnly: [] };
    for (const source of await sourcesOf(run)) {
      if (run.mine !== generation) return;
      await handleSource(run, source, editor, found);
    }
    if (run.mine === generation) {
      prompts.value = found.prompts;
      viewOnly.value = found.viewOnly;
    }
  }

  /**
   * Look at every held copy of the live page. Call it once the page has synced, with the editor
   * ready. A locked workspace keeps its copies and shows nothing.
   */
  async function scan(): Promise<void> {
    // Everything the scan works on is read here, together, before the first wait
    const editor = deps.editor();
    const orgId = authStore.currentOrganizationId;
    const pageId = deps.pageId();
    const userId = authStore.user?.id;
    if (!editor || !orgId || busy.value) return;
    if ((await currentWorkspaceKey()).kind === 'locked') return;
    // The member may have gone to another page, or the editor may be a new one, during the wait
    if (deps.pageId() !== pageId || deps.editor() !== editor) return;
    reset();
    const run: Run = { pageId, orgId, userId, mine: generation };
    busy.value = true;
    try {
      await scanRun(run, editor);
    } finally {
      if (run.mine === generation) busy.value = false;
    }
  }

  /** The copy is listed in the settings while it is on this device. */
  async function rememberDevice(run: Run, source: HeldSource, analysis: HeldAnalysis) {
    const { userId, orgId } = run;
    if (source.kind !== 'device' || !userId || analysis.nothingNew) return;
    await markHeldCopy(userId, orgId, run.pageId);
  }

  function viewOnlyOf(run: Run, analysis: HeldAnalysis, schema: Schema): ViewOnlyCopy {
    const { source } = analysis;
    const id = source.kind === 'draft' ? `draft-${source.id}` : 'device';
    return {
      id,
      download: () => downloadHtml(`${run.pageId}-my-copy.html`, htmlOf(source, schema)),
      remove: async () => {
        await removeSource(run, source);
        viewOnly.value = viewOnly.value.filter((item) => item.id !== id);
      },
    };
  }

  return { prompts, viewOnly, scan, reset };
}
