/**
 * The choice on the compare screen, as steps without a screen. `loadCopies` reads the two
 * server copies of a page that waits for a choice, as blocks, with nothing written.
 * `applyChoice` makes the page from the blocks that a member chose, and sends it through
 * the adoption path of the server (outcome CHOICE), which stores both original copies
 * first. It is the only writer, and it checks the revision and the digests, so two
 * members cannot both win. Nothing here runs unless the server has adoption on.
 */
import { getHTMLFromFragment } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { pagesService, type AdoptionRequest } from './pages.service';
import {
  UnmergeableError,
  blockEntriesOfHtml,
  blockEntriesOfYjs,
  blocksOfYjs,
  blocksOfHtml,
  type BlockEntry,
  buildStateFromBlocks,
  classifyServerCopies,
  docFromState,
} from './content-merge';
import {
  fromBase64,
  holdsCanvasElements,
  isAdoptionOff,
  resultOfError,
  sendAdoption,
  toBase64,
} from './page-adoption';
import {
  currentWorkspaceKey,
  sealAndSend,
  WaitingForKeyError,
  WorkspaceLockedError,
} from '@/composables/useWorkspaceCipher';
import { useEncryption } from '@/composables/useEncryption';

export interface ChoiceContext {
  orgId: string;
  pageId: string;
  schema: Schema;
  /** The saved text as the page shows it (decrypted in an encrypted workspace). */
  html: string;
  /** The revision that `html` came from. */
  revision: number;
}

type Skipped = { kind: 'skipped'; reason: 'off' | 'not-adoptable' | 'unsupported' | 'unavailable' };

export type LoadedCopies =
  | { kind: 'ready'; saved: string[]; older: string[] }
  /** The copies are the same now, or one of them is gone: there is nothing to choose. */
  | { kind: 'not-different' }
  | { kind: 'conflict' }
  | Skipped;

export type ChoiceResult =
  | { kind: 'applied'; lineage: string }
  | { kind: 'conflict' }
  | { kind: 'locked' }
  /** A copy cannot be read, or the result does not show the chosen blocks: nothing was sent. */
  | { kind: 'unreadable' }
  | Skipped;

/** The answer to an error that is no failure of the app. Other errors are thrown. */
function answerOf(error: unknown): Skipped | { kind: 'conflict' } {
  const result = resultOfError(error);
  if (result.kind === 'conflict') return result;
  if (result.kind === 'skipped') return result;
  throw new Error(`Unexpected answer ${result.kind}`);
}

/** The server state of the page, read once: null for a page that changed since it was read. */
async function readServerCopy(context: ChoiceContext) {
  const state = await pagesService.getContentState(context.orgId, context.pageId);
  if (state.contentRevision !== context.revision) return null;
  return { state, bytes: state.yjsState ? fromBase64(state.yjsState) : null };
}

export async function loadCopies(context: ChoiceContext): Promise<LoadedCopies> {
  if (isAdoptionOff()) return { kind: 'skipped', reason: 'off' };
  try {
    const read = await readServerCopy(context);
    if (!read) return { kind: 'conflict' };
    const doc = read.bytes ? docFromState(read.bytes) : null;
    try {
      if (holdsCanvasElements(doc)) return { kind: 'skipped', reason: 'not-adoptable' };
      const saved = blocksOfHtml(context.html, context.schema);
      const older = doc ? blocksOfYjs(doc, context.schema) : [];
      return classifyServerCopies(saved, older) === 'DIFFERENT'
        ? { kind: 'ready', saved, older }
        : { kind: 'not-different' };
    } finally {
      doc?.destroy();
    }
  } catch (error) {
    if (error instanceof UnmergeableError) return { kind: 'skipped', reason: 'unsupported' };
    return answerOf(error);
  }
}

/** Send the choice with its saved text in the form that the workspace stores. */
async function sendChoice(
  context: ChoiceContext,
  request: AdoptionRequest,
  html: string
): Promise<ChoiceResult> {
  const send = async (text: Pick<AdoptionRequest, 'htmlContent' | 'keyEpoch'>) => {
    const answer = await sendAdoption(context, { ...request, ...text });
    return { kind: 'applied' as const, lineage: answer.yjsLineage };
  };
  const key = await currentWorkspaceKey();
  switch (key.kind) {
    case 'plain':
      return send({ htmlContent: html });
    case 'locked':
      return { kind: 'locked' };
    case 'key':
      return sealAndSend(
        context.orgId,
        (present) => useEncryption().encryptContent(html, present),
        ({ sealed, keyEpoch }) => send({ htmlContent: sealed, keyEpoch })
      );
    default: {
      const unknown: never = key;
      throw new Error(`Unknown workspace key state: ${JSON.stringify(unknown)}`);
    }
  }
}

/** Block key to the node as a copy holds it. The saved text wins where both hold the block. */
function originalsOf(saved: BlockEntry[], older: BlockEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of [...older, ...saved]) map.set(entry.key, entry.json);
  return map;
}

const sameBlocks = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((block, index) => block === b[index]);

export async function applyChoice(
  context: ChoiceContext,
  chosen: readonly string[]
): Promise<ChoiceResult> {
  if (isAdoptionOff()) return { kind: 'skipped', reason: 'off' };
  // Negative space: an empty page is never the answer to two copies that both hold text
  if (chosen.length === 0) return { kind: 'unreadable' };
  try {
    const read = await readServerCopy(context);
    if (!read) return { kind: 'conflict' };
    const server = read.bytes ? docFromState(read.bytes) : null;
    const isCanvas = holdsCanvasElements(server);
    // The blocks as the two copies hold them: the page is built from these, not from the
    // keys of the comparison, so that the text keeps its own spacing
    let originals: Map<string, string>;
    try {
      if (isCanvas) return { kind: 'skipped', reason: 'not-adoptable' };
      originals = originalsOf(
        blockEntriesOfHtml(context.html, context.schema),
        server ? blockEntriesOfYjs(server, context.schema) : []
      );
    } finally {
      server?.destroy();
    }
    const nodes: string[] = [];
    for (const key of chosen) {
      const json = originals.get(key);
      // A chosen block that neither copy holds is no answer to this page
      if (json === undefined) return { kind: 'unreadable' };
      nodes.push(json);
    }

    const built = buildStateFromBlocks(nodes, context.schema, read.bytes);
    const doc = docFromState(built);
    let html: string;
    try {
      // The state and the text must both show the blocks that the member chose
      if (!sameBlocks(blocksOfYjs(doc, context.schema), chosen)) return { kind: 'unreadable' };
      const node = context.schema.nodeFromJSON({
        type: 'doc',
        content: nodes.map((json) => JSON.parse(json) as unknown),
      });
      html = getHTMLFromFragment(node.content, context.schema);
    } finally {
      doc.destroy();
    }
    if (!sameBlocks(blocksOfHtml(html, context.schema), chosen)) return { kind: 'unreadable' };

    const request: AdoptionRequest = {
      expectedRevision: read.state.contentRevision,
      outcome: 'CHOICE',
      stateDigest: read.state.stateDigest,
      htmlDigest: read.state.htmlDigest,
      yjsState: toBase64(built),
    };
    return await sendChoice(context, request, html);
  } catch (error) {
    if (error instanceof UnmergeableError) return { kind: 'unreadable' };
    if (error instanceof WorkspaceLockedError || error instanceof WaitingForKeyError) {
      return { kind: 'locked' };
    }
    return answerOf(error);
  }
}
