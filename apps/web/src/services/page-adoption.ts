/**
 * The adoption of a page on open: compare the two copies on detached documents, and
 * make the page live (SYNCED) only when one result is provable. Everything else keeps
 * the page on the saved-text path.
 *
 * Nothing here touches the editor or the live document. A device copy and a draft are
 * only looked at: they share no history with the adopted state, so they are never loaded
 * into it.
 */
import type * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { ApiError } from './api';
import { pagesService, type AdoptionRequest } from './pages.service';
import {
  UnmergeableError,
  blocksOfHtml,
  blocksOfYjs,
  buildStateFromHtml,
  classifyServerCopies,
  docFromState,
  footprint,
  type ServerCopyClass,
} from './content-merge';
import { docText } from '@/utils/heldText';

export interface AdoptionContext {
  orgId: string;
  pageId: string;
  schema: Schema;
  /** The saved text as the page shows it (decrypted in an encrypted workspace). */
  html: string;
  /** The revision that `html` came from. */
  revision: number;
  syncState: 'LEGACY' | 'NEEDS_CHOICE';
  /** The device copy of the page, loaded in the page view; only read. */
  deviceDoc: Y.Doc | null;
}

export type AdoptionResult =
  /** The page is live. `deviceCopyProven`: every text and mark of the device copy is in it. */
  | { kind: 'adopted'; lineage: string; outcome: ServerCopyClass; deviceCopyProven: boolean }
  /** The copies differ: the page waits for a choice, and stays on the saved-text path. */
  | { kind: 'needs-choice' }
  /** The server changed since the page was read: fetch the page again. */
  | { kind: 'conflict' }
  /** Nothing was changed, and nothing is wrong: the server has adoption off, or the page is no case for it. */
  | { kind: 'skipped'; reason: 'off' | 'not-adoptable' | 'unsupported' | 'unavailable' };

let adoptionOff = false;

/** Forget that the server answered ADOPTION_OFF (a test, or a new session). */
export function resetAdoptionOff(): void {
  adoptionOff = false;
}

/** Whether the server said that adoption is off: the page view then asks no more. */
export function isAdoptionOff(): boolean {
  return adoptionOff;
}

export const fromBase64 = (data: string) =>
  Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(text);
}

/** Not crypto.randomUUID(): a server on plain HTTP has no secure context. */
const newKey = () =>
  `adopt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random()
    .toString(36)
    .slice(2)}`;

const squash = (text: string) => text.replace(/\s+/g, '');

/** Whether a document holds an annotation, a mark or an element beside its body. */
export function hasMarks(doc: Y.Doc): boolean {
  return footprint(doc).size > 0;
}

/**
 * Whether a device copy holds nothing that the result lacks: all its text is in the
 * result, and each annotation or mark of it is too. Only then may it go.
 */
export function deviceCopyInResult(device: Y.Doc, result: Y.Doc): boolean {
  const have = squash(docText(result));
  const textInside = docText(device)
    .split('\n')
    .every((line) => squash(line) === '' || have.includes(squash(line)));
  if (!textInside) return false;
  const kept = footprint(result);
  for (const [name, was] of footprint(device)) {
    const now = kept.get(name);
    if (!now || now.length < was.length || [...was.keys].some((key) => !now.keys.has(key))) {
      return false;
    }
  }
  return true;
}

export function holdsCanvasElements(doc: Y.Doc | null): boolean {
  return !!doc && footprint(doc).has('canvas-elements');
}

function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'CONTENT_CHANGED';
}

/** The answer to an error that is no failure of the app. Other errors are thrown. */
export function resultOfError(error: unknown): AdoptionResult {
  if (isConflict(error)) return { kind: 'conflict' };
  if (error instanceof UnmergeableError) return { kind: 'skipped', reason: 'unsupported' };
  if (error instanceof ApiError) {
    if (error.code === 'ADOPTION_OFF') {
      adoptionOff = true;
      return { kind: 'skipped', reason: 'off' };
    }
    // No readable state goes to or comes from a workspace with sealed entries
    if (error.code === 'CONTENT_FORMAT_NOT_SUPPORTED') {
      return { kind: 'skipped', reason: 'unsupported' };
    }
    // The server judged the copies differently from this browser: nothing was changed
    if (error.code === 'ADOPTION_REFUSED') return { kind: 'skipped', reason: 'unsupported' };
    if (error.code === 'PAGE_NOT_ADOPTABLE' || error.code === 'PAGE_ALREADY_SYNCED') {
      return { kind: 'skipped', reason: 'not-adoptable' };
    }
    // The member cannot edit it (any more), or the state cannot be read: nothing to do here
    if (error.code === 'PAGE_READ_ONLY' || error.code === 'PAGE_STATE_UNREADABLE') {
      return { kind: 'skipped', reason: 'unavailable' };
    }
  }
  throw error;
}

/** Send the request. After a network failure it is sent once more, with the same key. */
export async function sendAdoption(
  context: Pick<AdoptionContext, 'orgId' | 'pageId'>,
  request: AdoptionRequest
) {
  const { orgId, pageId } = context;
  const key = newKey();
  try {
    return await pagesService.adoptPage(orgId, pageId, request, key);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'NETWORK_ERROR') throw error;
    return pagesService.adoptPage(orgId, pageId, request, key);
  }
}

/**
 * The state for saved text that has none of its own, checked: it must show the saved
 * text again, block for block. Null when it does not, so that nothing is sent.
 */
function buildChecked(
  context: AdoptionContext,
  stateBytes: Uint8Array | null,
  htmlBlocks: string[]
) {
  const built = buildStateFromHtml(context.html, context.schema, stateBytes);
  const doc = docFromState(built);
  const again = blocksOfYjs(doc, context.schema);
  if (again.length === htmlBlocks.length && again.every((block, i) => block === htmlBlocks[i])) {
    return { bytes: built, doc };
  }
  doc.destroy();
  return null;
}

async function attempt(context: AdoptionContext): Promise<AdoptionResult> {
  const { orgId, pageId } = context;
  const state = await pagesService.getContentState(orgId, pageId);
  // The page and its state were read apart: a change between the two reads
  if (state.contentRevision !== context.revision) return { kind: 'conflict' };

  const stateBytes = state.yjsState ? fromBase64(state.yjsState) : null;
  const serverDoc = stateBytes ? docFromState(stateBytes) : null;
  // A canvas made through the web is stored as a document: its elements are the work
  if (holdsCanvasElements(serverDoc) || holdsCanvasElements(context.deviceDoc)) {
    serverDoc?.destroy();
    return { kind: 'skipped', reason: 'not-adoptable' };
  }
  let built: ReturnType<typeof buildChecked> = null;
  try {
    const htmlBlocks = blocksOfHtml(context.html, context.schema);
    const yjsBlocks = serverDoc ? blocksOfYjs(serverDoc, context.schema) : [];
    const outcome = classifyServerCopies(htmlBlocks, yjsBlocks);

    if (outcome === 'DIFFERENT') {
      if (context.syncState !== 'NEEDS_CHOICE') {
        await pagesService.markNeedsChoice(orgId, pageId, state.contentRevision);
      }
      return { kind: 'needs-choice' };
    }

    const request: AdoptionRequest = {
      expectedRevision: state.contentRevision,
      outcome,
      stateDigest: state.stateDigest,
      htmlDigest: state.htmlDigest,
    };
    if (outcome === 'ONLY_HTML') {
      built = buildChecked(context, stateBytes, htmlBlocks);
      if (!built) return { kind: 'skipped', reason: 'unsupported' };
      request.yjsState = toBase64(built.bytes);
    }

    const answer = await sendAdoption(context, request);
    const result = built?.doc ?? serverDoc;
    const proven =
      !context.deviceDoc || (!!result && deviceCopyInResult(context.deviceDoc, result));
    return { kind: 'adopted', lineage: answer.yjsLineage, outcome, deviceCopyProven: proven };
  } finally {
    serverDoc?.destroy();
    built?.doc.destroy();
  }
}

/**
 * One attempt per call. A conflict means: fetch the page again. Every request that
 * changes the server carries an Idempotency-Key and is repeated once after a network
 * failure with the same key, so that it never runs twice.
 */
export async function adoptOnOpen(context: AdoptionContext): Promise<AdoptionResult> {
  if (adoptionOff) return { kind: 'skipped', reason: 'off' };
  try {
    return await attempt(context);
  } catch (error) {
    return resultOfError(error);
  }
}
