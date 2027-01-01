import { computed, ref, shallowRef, watch } from 'vue';
import type * as Y from 'yjs';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/stores';
import { useToast } from '@/composables/useToast';
import type { BridgeProblem } from '@/services/e2ee-doc';
import {
  EnvelopeSession,
  NoWorkspaceKeyError,
  type EnvelopeSessionOptions,
} from '@/services/envelope-session';
import { updateRequired } from '@/services/client-version';
import { containsState } from '@/services/contains-state';
import { readLocalCopy } from '@/services/local-ydoc';
import { markCopyLocalOnly } from '@/services/offline-cache';
import { copyLineage, syncFormatOf, type SyncFormat } from '@/services/sync-format';
import { localCopyOwner } from './localCopyOwner';
import { useLocalPageCopy } from './useLocalPageCopy';
import { workspaceEntryCipher } from './useWorkspaceCipher';

/**
 * Why the edits of a page do not reach the server, for good: `too-large`: an edit is too large
 * to send. `page-full`: the page is. `refused`: the server does not take what this app sends.
 */
export type SaveProblem = 'too-large' | 'page-full' | 'refused';

/** The part of a session that useCollaboration follows. */
type SessionHooks = Pick<EnvelopeSessionOptions, 'onChange' | 'onAborted'>;

/** For useCollaboration: how the pages of an end-to-end encrypted workspace sync. */
export interface SealedSync {
  /** The format of the workspace that is open now, or null while it is not known. */
  format: () => SyncFormat | null;
  /** Somebody is signed in, as far as this tab knows. */
  signedIn: () => boolean;
  /** Whether the member may edit the page that is shown, or null while that is not known. */
  canWrite: () => boolean | null;
  /** Another document is opened, or none: forget what was said about the last one. */
  reset: () => void;
  /** Null: nothing may be opened now, and the page shows why. */
  open: (request: {
    docName: string;
    lineage: string;
    inner: Y.Doc;
    hooks: SessionHooks;
  }) => Promise<EnvelopeSession | null>;
  /** The server took the first state of this page, and the page holds all of it. */
  opened: () => void;
  saveProblem: (problem: SaveProblem) => void;
}

/**
 * The encrypted sync (content format 2) of the page or canvas that a view shows: what
 * useCollaboration needs for it, and what the member must be told.
 */
export function useSealedSync(deps: { canWrite: () => boolean | null; onLocked?: () => void }) {
  const t = i18n.global.t;
  const authStore = useAuthStore();
  const { openLocalCopy } = useLocalPageCopy();

  const session = shallowRef<EnvelopeSession | null>(null);
  /** There is no key for the workspace in this tab, so nothing of the page is open. */
  const locked = ref(false);
  /** The member asked for a lock or a sign-out: no edit is taken any more. */
  const finishing = ref(false);
  const saveProblem = ref<SaveProblem | null>(null);
  /** A part of the page could not be read. */
  const unreadable = ref(false);
  /** This device has a copy of the page that is not used and was not sent. */
  const unusedCopy = ref(false);
  let shown: { docName: string; lineage: string } | null = null;

  function format(): SyncFormat | null {
    const org = authStore.currentOrganization;
    return org ? syncFormatOf(org) : null;
  }

  function reset() {
    session.value = null;
    shown = null;
    locked.value = false;
    finishing.value = false;
    saveProblem.value = null;
    unreadable.value = false;
    unusedCopy.value = false;
  }

  function onProblem(problem: BridgeProblem) {
    switch (problem.kind) {
      case 'unreadable-entry':
        console.warn('A part of an encrypted page could not be read:', problem.error);
        unreadable.value = true;
        return;
      case 'update-too-large':
        saveProblem.value = 'too-large';
        return;
      case 'seal-failed':
      case 'open-failed':
      case 'compaction-failed':
      case 'snapshot-too-large':
        // The bridge goes on, and the edits that wait show as not synced
        console.warn(`The sync of an encrypted page reports "${problem.kind}":`, problem.error);
        return;
      default: {
        const unknown: never = problem;
        throw new Error(`Unknown problem ${JSON.stringify(unknown)}`);
      }
    }
  }

  /** The copy is the only one of its content: the cache limit must not delete it. */
  async function keepForeignCopy(docName: string, lineage: string) {
    const owner = await localCopyOwner();
    const [orgId, pageId] = docName.split('/');
    if (!owner || !orgId || !pageId) return;
    await markCopyLocalOnly(owner.userId, orgId, pageId, copyLineage('envelope', lineage), true);
  }

  const open: SealedSync['open'] = async ({ docName, lineage, inner, hooks }) => {
    const orgId = docName.split('/')[0]!;
    const mine = { docName, lineage };
    shown = mine;
    const userId = authStore.user?.id;
    const maxEntryBytes = authStore.entryMaxBytes;
    if (!maxEntryBytes) {
      console.error('The server did not say how large an entry may be: the page does not sync');
      saveProblem.value = 'refused';
      return null;
    }
    const ours = <A extends unknown[]>(run: (...args: A) => void) => {
      return (...args: A) => {
        if (shown === mine) run(...args);
      };
    };
    const made = await EnvelopeSession.open({
      ...hooks,
      key: `${userId}:${docName}/${lineage}`,
      // No wait between the start of this function and here: the session hears of each lock
      cipher: async () => (userId ? workspaceEntryCipher(orgId) : null),
      maxEntryBytes,
      inner,
      readOnly: deps.canWrite() !== true,
      openLocal: (envelope) =>
        openLocalCopy(envelope, `${docName}/${copyLineage('envelope', lineage)}`).catch(
          (error: unknown) => {
            // No local copy (private mode, quota): go on with the server only
            console.warn('Failed to load the local copy of the document:', error);
            return null;
          }
        ),
      onProblem: ours(onProblem),
      onFinish: ours(() => {
        finishing.value = true;
      }),
      onForeignCopy: ours(() => {
        unusedCopy.value = true;
        keepForeignCopy(docName, lineage).catch((error: unknown) =>
          console.warn('Failed to mark a copy that must stay on this device:', error)
        );
      }),
      onAborted: () => {
        hooks.onAborted?.();
        if (shown !== mine) return;
        reset();
        locked.value = true;
        deps.onLocked?.();
      },
      // Also after the view is gone
      onEditsLost: () => useToast().warning(t('sealedSync.editsLost'), 0),
    }).catch((error: unknown) => {
      if (!(error instanceof NoWorkspaceKeyError)) throw error;
      if (shown === mine) locked.value = true;
      return null;
    });
    if (shown === mine) session.value = made;
    return made;
  };

  /**
   * A copy from before the workspace changed its format. It is never sent and never deleted
   * here. The member is told when it holds something that the page does not.
   */
  async function lookAtFormerCopy() {
    const mine = shown;
    const inner = session.value?.inner;
    const owner = await localCopyOwner();
    if (!mine || !inner || !owner) return;
    const pageId = mine.docName.split('/')[1]!;
    const copy = await readLocalCopy({ ...owner, pageId, lineage: mine.lineage });
    if (!copy) return;
    try {
      if (shown === mine && !containsState(inner, copy)) unusedCopy.value = true;
    } finally {
      copy.destroy();
    }
  }

  function opened() {
    lookAtFormerCopy().catch((error: unknown) =>
      console.warn('Failed to look at an older copy of the page on this device:', error)
    );
  }

  watch(
    format,
    (now) => {
      if (now === 'unknown') updateRequired.value = true;
    },
    { immediate: true }
  );

  const sync: SealedSync = {
    format,
    signedIn: () => !!authStore.user,
    canWrite: deps.canWrite,
    reset,
    open,
    opened,
    saveProblem: (problem) => {
      saveProblem.value = problem;
    },
  };

  /** What the view shows about it (SealedSyncNotices.vue). */
  const notices = computed(() => ({
    saveProblem: saveProblem.value,
    unreadable: unreadable.value,
    unusedCopy: unusedCopy.value,
  }));

  return { sync, session, locked, finishing, notices };
}
