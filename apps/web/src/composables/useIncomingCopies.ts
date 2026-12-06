import { shallowRef } from 'vue';
import type { Editor } from '@tiptap/core';
import { i18n } from '@/i18n';
import { isSealedContent } from '@librediary/shared/utils';
import { ApiError } from '@/services/api';
import { useAuthStore } from '@/stores';
import { useToast } from '@/composables/useToast';
import { snapshotBeforeReplacing } from '@/services/live-snapshot';
import { pagesService, type IncomingCopy } from '@/services/pages.service';
import {
  UnmergeableError,
  blockEntriesOfDocument,
  blockEntriesOfHtml,
  type BlockEntry,
} from '@/services/content-merge';
import { applyBlockEdits, planBlockEdits } from '@/services/apply-blocks';
import { useEncryption } from './useEncryption';
import { currentWorkspaceKey } from './useWorkspaceCipher';
import type { HeldPromptModel } from './useHeldCopies';

/** What to do with an incoming copy, from the page as it is and the source of the text. */
export type IncomingRule = 'drop' | 'insert' | 'append' | 'compare';

/**
 * The clean cases need no question: the text equals the page (drop the mark), the page is
 * empty (insert it), or the text came from quick capture, whose meaning is "add this to the page"
 * (append it). Any other text is a replacement that the editors of the page did not see.
 */
export function ruleFor(
  source: IncomingCopy['source'],
  page: readonly BlockEntry[],
  incoming: readonly BlockEntry[]
): IncomingRule {
  // Equal means the same blocks in the same order: text with blocks left out is a replacement
  const equal =
    incoming.length === page.length && incoming.every((entry, i) => entry.key === page[i]?.key);
  if (equal) return 'drop';
  if (page.length === 0) return 'insert';
  return source === 'quick-capture' ? 'append' : 'compare';
}

/**
 * The keys of the incoming blocks that the page does not hold yet. Quick capture sends the text of
 * the page with the note after it, so the blocks that the page holds are not added a second time.
 */
function blocksToAdd(page: readonly BlockEntry[], incoming: readonly BlockEntry[]): string[] {
  const held = new Map<string, number>();
  for (const entry of page) held.set(entry.key, (held.get(entry.key) ?? 0) + 1);
  const added: string[] = [];
  for (const entry of incoming) {
    const left = held.get(entry.key) ?? 0;
    if (left > 0) held.set(entry.key, left - 1);
    else added.push(entry.key);
  }
  return added;
}

export interface IncomingDeps {
  pageId: () => string;
  editor: () => Editor | null;
}

type ApplyResult =
  { status: 'applied' } | { status: 'taken' } | { status: 'pending'; count: number };

/** The member left the page, or its editor was built again, while the copy was being taken. */
class PageLeftError extends Error {
  constructor() {
    super('The page was left: the copy stays waiting');
  }
}

/**
 * Put the chosen blocks into the page, and say how many places did not take them: places that
 * changed meanwhile, and a block that is not in the page afterwards. Zero means all is in.
 */
function putIntoPage(
  editor: Editor,
  compared: string[],
  chosen: string[],
  originals: ReadonlyMap<string, string>
): number {
  const plan = planBlockEdits(editor.state.doc, compared, chosen, originals, editor.schema);
  if (plan.ops.length > 0) editor.view.dispatch(applyBlockEdits(editor.state.tr, plan));
  if (plan.skipped > 0) return plan.skipped;
  const inPage = new Set(blockEntriesOfDocument(editor.state.doc).map((e) => e.key));
  const missing = chosen.filter((key) => !compared.includes(key) && !inPage.has(key));
  return missing.length > 0 ? 1 : 0;
}

const isTaken = (error: unknown) =>
  error instanceof ApiError && error.code === 'INCOMING_COPY_TAKEN';

/**
 * What a live page does with text that an outside client wrote to it: MCP, or quick capture.
 * The server keeps that text as an incoming copy. A member who can edit gets each one here.
 * A copy is taken first, so that two members who have the page open apply it once.
 */
export function useIncomingCopies(deps: IncomingDeps) {
  const t = i18n.global.t;
  const authStore = useAuthStore();
  const prompts = shallowRef<HeldPromptModel[]>([]);
  let running = false;
  let again = false;
  let generation = 0;

  async function textOf(stored: string): Promise<string | null> {
    if (!isSealedContent(stored)) return stored;
    const key = await currentWorkspaceKey();
    if (key.kind !== 'key') return null;
    return useEncryption().decryptContent(stored, key.key);
  }

  /**
   * Take the copy, put `chosen` into the page, and say that it is in only when it is. The plan is
   * made on the live editor now, not on the one from before the waits. A place that changed, an
   * editor that is gone, or a page that was left gives the copy back, and it stays waiting.
   */
  async function takeAndApply(
    copy: Pick<IncomingCopy, 'id'>,
    compared: string[],
    chosen: string[],
    originals: ReadonlyMap<string, string>
  ): Promise<ApplyResult> {
    const orgId = authStore.currentOrganizationId;
    if (!orgId) throw new Error('No workspace');
    const pageId = deps.pageId();
    try {
      await pagesService.claimIncomingCopy(orgId, pageId, copy.id);
    } catch (error) {
      if (isTaken(error)) return { status: 'taken' };
      throw error;
    }
    const release = () => pagesService.settleIncomingCopy(orgId, pageId, copy.id, 'released');
    try {
      const before = deps.editor();
      if (before) await snapshotBeforeReplacing(orgId, pageId, before.state.doc, chosen);
      // After the wait: the member may have left the page, and the editor may be a new one
      const editor = deps.editor();
      if (!editor || deps.pageId() !== pageId) throw new PageLeftError();
      const count = putIntoPage(editor, compared, chosen, originals);
      if (count > 0) {
        await release();
        return { status: 'pending', count };
      }
    } catch (error) {
      await release();
      throw error;
    }
    await pagesService.settleIncomingCopy(orgId, pageId, copy.id, 'applied');
    return { status: 'applied' };
  }

  /** The blocks of the text, or null while the text cannot be read (a locked workspace, or no blocks). */
  async function blocksOf(copy: IncomingCopy, editor: Editor): Promise<BlockEntry[] | null> {
    const html = await textOf(copy.htmlContent);
    if (html === null) return null;
    try {
      return blockEntriesOfHtml(html, editor.schema);
    } catch (error) {
      if (!(error instanceof UnmergeableError)) throw error;
      return null;
    }
  }

  const withoutPrompt = (id: string) => {
    prompts.value = prompts.value.filter((item) => item.id !== id);
  };

  /** Text that replaces what the page holds: the member chooses, and the copy is taken then. */
  function questionFor(copy: IncomingCopy, incoming: BlockEntry[]): HeldPromptModel {
    const id = `incoming-${copy.id}`;
    return {
      id,
      bannerText: t('heldCopy.bannerIncoming'),
      copyLabel: t('heldCopy.sentByApp'),
      copy: incoming,
      notes: [],
      apply: async (chosen, compared, known) => {
        const result = await takeAndApply(copy, compared, chosen, known);
        if (result.status === 'pending') {
          return {
            done: false,
            message: t('heldCopy.skipped', { count: result.count }, result.count),
          };
        }
        withoutPrompt(id);
        if (result.status === 'taken') return { done: true, message: t('heldCopy.takenByOther') };
        useToast().success(t('heldCopy.done'));
        return { done: true };
      },
    };
  }

  async function handle(copy: IncomingCopy, editor: Editor): Promise<HeldPromptModel | null> {
    const incoming = await blocksOf(copy, editor);
    if (!incoming) return null;
    const page = blockEntriesOfDocument(editor.state.doc);
    const rule = ruleFor(copy.source, page, incoming);
    if (rule === 'compare') return questionFor(copy, incoming);

    const originals = new Map<string, string>();
    for (const entry of [...incoming, ...page]) originals.set(entry.key, entry.json);
    const keys = page.map((entry) => entry.key);
    const chosen = rule === 'drop' ? keys : [...keys, ...blocksToAdd(page, incoming)];
    const result = await takeAndApply(copy, keys, chosen, originals);
    if (result.status === 'pending') {
      useToast().info(t('heldCopy.skipped', { count: result.count }, result.count));
    } else if (result.status === 'applied' && rule !== 'drop') {
      useToast().info(t(rule === 'append' ? 'heldCopy.captureAdded' : 'heldCopy.incomingAdded'));
    }
    return null;
  }

  /** One pass over the waiting copies of a page: the clean ones at once, the others as questions. */
  async function pass(orgId: string, pageId: string, mine: number, editor: Editor) {
    const { copies } = await pagesService.listIncomingCopies(orgId, pageId);
    const questions: HeldPromptModel[] = [];
    for (const copy of copies) {
      if (mine !== generation) return;
      try {
        const question = await handle(copy, deps.editor() ?? editor);
        if (question) questions.push(question);
      } catch (error) {
        console.warn('Text sent to this page was not handled and stays waiting:', error);
      }
    }
    if (mine === generation) prompts.value = questions;
  }

  /** Forget the questions of the page that was left, and stop a scan that is still running. */
  function reset(): void {
    generation += 1;
    prompts.value = [];
    again = false;
    running = false;
  }

  /** Read the waiting copies, and handle each. A request that comes during a scan runs after it. */
  async function scan(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    const editor = deps.editor();
    const orgId = authStore.currentOrganizationId;
    if (!editor || !orgId) return;
    const mine = generation;
    running = true;
    try {
      do {
        again = false;
        await pass(orgId, deps.pageId(), mine, editor);
      } while (again && mine === generation);
    } finally {
      if (mine === generation) running = false;
    }
  }

  return { prompts, scan, reset };
}
