/**
 * The adoption of a canvas on open. A canvas has no saved text: its elements live only in the
 * Yjs state, so the state on the server is the canvas, and nothing is compared. A canvas with
 * a state that holds anything is adopted as it is (ONLY_YJS). A canvas with no state is adopted
 * empty (BOTH_EMPTY), and the elements of this device are united into it afterwards. Many canvases
 * made before 16/06/2026 are stored with the type "document": the server judges them by their content.
 */
import { pagesService, type AdoptionRequest } from './pages.service';
import { UnmergeableError, docFromState, footprint } from './content-merge';
import {
  fromBase64,
  isAdoptionOff,
  resultOfError,
  sendAdoption,
  type AdoptionResult,
} from './page-adoption';

export interface CanvasAdoptionContext {
  orgId: string;
  pageId: string;
  /** The revision that the page was read at. */
  revision: number;
}

/** The answer as the page view reads it. A canvas is never put in NEEDS_CHOICE. */
export type CanvasAdoptionResult = Exclude<AdoptionResult, { kind: 'needs-choice' }>;

async function attempt(context: CanvasAdoptionContext): Promise<CanvasAdoptionResult> {
  const { orgId, pageId } = context;
  const state = await pagesService.getContentState(orgId, pageId);
  // The page and its state were read apart: a change between the two reads
  if (state.contentRevision !== context.revision) return { kind: 'conflict' };

  let outcome: AdoptionRequest['outcome'] = 'BOTH_EMPTY';
  if (state.yjsState) {
    const doc = docFromState(fromBase64(state.yjsState));
    try {
      // As the server reads it: a canvas that holds elements, or one that holds none
      const elements = footprint(doc).get('canvas-elements');
      outcome =
        elements && (elements.keys.size > 0 || elements.length > 0) ? 'ONLY_YJS' : 'BOTH_EMPTY';
    } finally {
      doc.destroy();
    }
  }
  const answer = await sendAdoption(context, {
    expectedRevision: state.contentRevision,
    outcome,
    stateDigest: state.stateDigest,
    htmlDigest: state.htmlDigest,
  });
  return {
    kind: 'adopted',
    lineage: answer.yjsLineage,
    outcome: outcome === 'ONLY_YJS' ? 'ONLY_YJS' : 'BOTH_EMPTY',
    deviceCopyProven: false,
  };
}

/**
 * One attempt per call. A conflict means: read the page again. The request carries an
 * Idempotency-Key and is repeated once after a network failure with the same key.
 */
export async function adoptCanvasOnOpen(
  context: CanvasAdoptionContext
): Promise<CanvasAdoptionResult> {
  if (isAdoptionOff()) return { kind: 'skipped', reason: 'off' };
  try {
    return await attempt(context);
  } catch (error) {
    if (error instanceof UnmergeableError) return { kind: 'skipped', reason: 'unsupported' };
    const result = resultOfError(error);
    if (result.kind === 'needs-choice') {
      throw new Error('A canvas is never put in NEEDS_CHOICE', { cause: error });
    }
    return result;
  }
}

/** Whether a canvas that was just read may be made live by this member now. */
export function mayAdoptCanvas(
  page: { syncState?: string; canEdit?: boolean },
  online: boolean
): boolean {
  return page.syncState !== 'SYNCED' && page.canEdit !== false && online && !isAdoptionOff();
}
