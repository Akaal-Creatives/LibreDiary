import { ref, shallowRef } from 'vue';
import type * as Y from 'yjs';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/stores';
import { CANVAS_MAP, uniteDocs } from '@/services/unite-maps';
import { buildSavedCopy, deviceLabel, finishHeld, holdsMarks } from '@/services/held-copy';
import { markHeldCopy, unmarkHeldCopy } from '@/services/held-index';
import { pagesService } from '@/services/pages.service';
import { currentWorkspaceKey } from './useWorkspaceCipher';
import { useDeviceCopy } from './useDeviceCopy';
import type { ViewOnlyCopy } from './useHeldCopies';

export interface HeldCanvasDeps {
  canvasId: () => string;
  /** The live document of the canvas. */
  liveDoc: () => Y.Doc | null;
  canEdit: () => boolean;
}

/** A step of a run that ended, because the canvas was left or the copy was read again. */
class StaleRunError extends Error {
  constructor() {
    super('The run is over: the copy stays where it is');
  }
}

/** The elements of a held canvas copy as a file, for a member who can only read the canvas. */
function elementsAsJson(doc: Y.Doc): string {
  // Own properties are defined, never assigned: a key such as __proto__ is only a key
  const elements = Object.fromEntries(doc.getMap<unknown>(CANVAS_MAP).entries());
  return JSON.stringify({ elements }, null, 2);
}

function downloadJson(name: string, json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * The copy of a canvas that this device holds from before the canvas was live. A canvas has no
 * saved text, so its device copy can be the only place that holds the work of the last days. It
 * is never compared. Every element and annotation is united into the live canvas, after the
 * server has kept the copy, and nothing is removed because the live canvas lacks it.
 */
export function useHeldCanvas(deps: HeldCanvasDeps) {
  const t = i18n.global.t;
  const authStore = useAuthStore();
  const deviceCopy = useDeviceCopy();
  const notice = ref<string | null>(null);
  const viewOnly = shallowRef<ViewOnlyCopy[]>([]);
  let held: Y.Doc | null = null;
  let generation = 0;

  /**
   * What one run works on, fixed when it starts. A step after a wait uses these, never the canvas
   * that is open by then, so that a copy of one canvas is never kept, united or deleted under
   * another.
   */
  interface Run {
    canvasId: string;
    orgId: string;
    userId: string | undefined;
    live: Y.Doc;
    mine: number;
  }

  /** The run is over when the canvas was left, or the copy was read again. */
  function assertCurrent(run: Run): void {
    if (
      run.mine !== generation ||
      deps.canvasId() !== run.canvasId ||
      deps.liveDoc() !== run.live
    ) {
      throw new StaleRunError();
    }
  }

  function reset() {
    generation += 1;
    held?.destroy();
    held = null;
    notice.value = null;
    viewOnly.value = [];
  }

  async function removeCopy(run: Run) {
    assertCurrent(run);
    const { canvasId, userId, orgId } = run;
    // A copy that another tab has open stays, and stays listed
    const removed = await deviceCopy.removeOld(canvasId);
    if (removed && userId) await unmarkHeldCopy(userId, orgId, canvasId);
  }

  async function keepOnServer(run: Run, doc: Y.Doc) {
    assertCurrent(run);
    const request = await buildSavedCopy(
      { kind: 'device', doc },
      await currentWorkspaceKey(),
      deviceLabel(navigator.userAgent, new Date())
    );
    if (!request) throw new Error('The workspace is locked');
    assertCurrent(run);
    await pagesService.storeDeviceCopy(run.orgId, run.canvasId, request);
  }

  /** A member who can only read the canvas keeps the copy, and may download or delete it. */
  function offerToReader(run: Run, doc: Y.Doc) {
    viewOnly.value = [
      {
        id: 'canvas',
        download: () => downloadJson(`${run.canvasId}-my-copy.json`, elementsAsJson(doc)),
        remove: async () => {
          await removeCopy(run);
          viewOnly.value = [];
        },
      },
    ];
  }

  /** The words for the member, when the copy added items to the canvas. */
  function noticeFor(counts: { added: number; doubled: number }): string | null {
    if (counts.added === 0) return null;
    const lines = [t('canvas.itemsAdded', { count: counts.added }, counts.added)];
    if (counts.doubled > 0) {
      lines.push(t('canvas.itemsDoubled', { count: counts.doubled }, counts.doubled));
    }
    return lines.join(' ');
  }

  /** Keep the copy on the server, unite it into the live canvas, and only then remove it. */
  async function uniteHeld(run: Run, doc: Y.Doc) {
    const counts = await finishHeld({
      keep: () => keepOnServer(run, doc),
      change: () => {
        assertCurrent(run);
        return { ...uniteDocs(run.live, doc), skipped: 0 };
      },
      remove: () => removeCopy(run),
    });
    if (run.mine === generation) notice.value = noticeFor(counts);
  }

  /** The copy is listed in the settings while it is on this device. */
  async function markHeld(run: Run) {
    if (run.userId) await markHeldCopy(run.userId, run.orgId, run.canvasId);
  }

  /** The copy of this device, or null when there is none, or when the run is over by the time it is read. */
  async function readHeld(ctx: Run): Promise<Y.Doc | null> {
    const doc = await deviceCopy.readOld(ctx.canvasId);
    if (doc && ctx.mine !== generation) {
      doc.destroy();
      return null;
    }
    return doc;
  }

  /** What to do with a copy that holds something: unite it, or keep it for a member who cannot edit. */
  async function handleHeld(ctx: Run, doc: Y.Doc) {
    if (!holdsMarks(doc)) return removeCopy(ctx);
    await markHeld(ctx);
    if (deps.canEdit()) await uniteHeld(ctx, doc);
    else offerToReader(ctx, doc);
  }

  /**
   * Fix what the run works on. Everything is read here, together, before the first wait. Null when
   * there is nothing to do: no live canvas, a locked workspace, or a canvas that was left during
   * the wait.
   */
  async function begin(): Promise<Run | null> {
    const live = deps.liveDoc();
    const orgId = authStore.currentOrganizationId;
    const canvasId = deps.canvasId();
    const userId = authStore.user?.id;
    if (!live || !orgId || (await currentWorkspaceKey()).kind === 'locked') return null;
    if (deps.canvasId() !== canvasId || deps.liveDoc() !== live) return null;
    reset();
    return { canvasId, orgId, userId, live, mine: generation };
  }

  /** Call it once the live canvas has synced. A locked workspace keeps the copy and shows nothing. */
  async function run(): Promise<void> {
    const ctx = await begin();
    if (!ctx) return;
    const doc = await readHeld(ctx);
    if (!doc) return;
    held = doc;
    try {
      await handleHeld(ctx, doc);
    } catch (error) {
      // The canvas was left: nothing more is done, and the copy stays on this device
      if (error instanceof StaleRunError) return;
      // Offline, or the server did not confirm: the copy stays on this device, and the next visit tries again
      console.warn('The copy of the canvas from this device was not handled:', error);
    }
  }

  return { notice, viewOnly, run, reset };
}
