/**
 * Saved copies in the version history (LD-37.1): read one in the browser, and bring it back into
 * a live page. A copy can be HTML, a Yjs state, or a sealed form of either, so the browser opens
 * it. A restore never overwrites: the page as it is now is kept on the server first, and the
 * chosen blocks reach the live document as one edit, so every connected member gets them.
 */
import type * as Y from 'yjs';
import type { Editor } from '@tiptap/vue-3';
import type { Schema } from '@tiptap/pm/model';
import { ApiError } from '@/services/api';
import { pagesService, type SavedCopySummary } from '@/services/pages.service';
import { fromBase64 } from '@/services/page-adoption';
import {
  blockEntriesOfDocument,
  blockEntriesOfHtml,
  blockEntriesOfYjs,
  docFromState,
  type BlockEntry,
} from '@/services/content-merge';
import { buildSavedCopy, deviceLabel } from '@/services/held-copy';
import { putIntoPage } from '@/services/apply-blocks';
import { uniteDocs } from '@/services/unite-maps';
import {
  currentWorkspaceKey,
  WorkspaceLockedError,
  type WorkspaceKeyState,
} from '@/composables/useWorkspaceCipher';
import { useEncryption } from '@/composables/useEncryption';
import { docText, htmlText } from '@/utils/heldText';
import { yjsStateToHtml } from '@/services/yjs-to-html';

export type SavedCopyContent =
  | { kind: 'locked' }
  /** `editors-only`: the server opens this copy only for a member who can edit. */
  | { kind: 'unreadable'; why: 'editors-only' | 'unreadable' }
  | {
      kind: 'text';
      text: string;
      /** Null: the copy holds blocks this editor cannot place, so it cannot be brought back. */
      blocks: BlockEntry[] | null;
      /** The Yjs document of the copy: its annotations and canvas elements are united too. */
      doc: Y.Doc | null;
      /** The copy as HTML, for the read-only editor preview. Null: show the text only. */
      html: string | null;
    };

const decoder = new TextDecoder();

type OpenKey = Exclude<WorkspaceKeyState, { kind: 'locked' }>;

function htmlContent(html: string, schema: Schema | null): SavedCopyContent {
  let blocks: BlockEntry[] | null = null;
  if (schema) {
    try {
      blocks = blockEntriesOfHtml(html, schema);
    } catch (error) {
      console.warn('A saved copy has blocks this editor cannot place:', error);
    }
  }
  return { kind: 'text', text: htmlText(html), blocks, doc: null, html };
}

function stateContent(state: Uint8Array, schema: Schema | null): SavedCopyContent {
  const doc = docFromState(state);
  let blocks: BlockEntry[] | null = null;
  if (schema) {
    try {
      blocks = blockEntriesOfYjs(doc, schema);
    } catch (error) {
      console.warn('A saved copy has blocks this editor cannot place:', error);
    }
  }
  const html = schema ? yjsStateToHtml(state, schema) : null;
  return { kind: 'text', text: docText(doc), blocks, doc, html };
}

async function open(
  format: 'HTML_PLAIN' | 'HTML_ENVELOPE' | 'YJS_PLAIN' | 'YJS_CLIENT_ENCRYPTED',
  bytes: Uint8Array,
  key: OpenKey,
  schema: Schema | null
): Promise<SavedCopyContent> {
  switch (format) {
    case 'HTML_PLAIN':
      return htmlContent(decoder.decode(bytes), schema);
    case 'HTML_ENVELOPE': {
      // Ciphertext in a workspace that is no longer encrypted cannot be read
      if (key.kind !== 'key') return { kind: 'unreadable', why: 'unreadable' };
      const html = await useEncryption().decryptContent(decoder.decode(bytes), key.key);
      return htmlContent(html, schema);
    }
    case 'YJS_PLAIN':
      return stateContent(bytes, schema);
    case 'YJS_CLIENT_ENCRYPTED': {
      if (key.kind !== 'key') return { kind: 'unreadable', why: 'unreadable' };
      return stateContent(await useEncryption().decryptBinary(bytes, key.key), schema);
    }
    default: {
      const unknown: never = format;
      throw new Error(`Unknown saved copy format ${String(unknown)}`);
    }
  }
}

/** The content of a saved copy. A locked workspace fetches nothing: names and dates only. */
export async function readSavedCopy(
  orgId: string,
  pageId: string,
  copy: SavedCopySummary,
  schema: Schema | null
): Promise<SavedCopyContent> {
  const key = await currentWorkspaceKey();
  if (key.kind === 'locked') return { kind: 'locked' };
  let read;
  try {
    read = await pagesService.readSavedCopy(orgId, pageId, copy.id);
  } catch (error) {
    if (error instanceof ApiError && error.code === 'PAGE_READ_ONLY') {
      return { kind: 'unreadable', why: 'editors-only' };
    }
    if (error instanceof ApiError && error.code === 'SAVED_COPY_UNREADABLE') {
      return { kind: 'unreadable', why: 'unreadable' };
    }
    throw error;
  }
  try {
    return await open(read.format, fromBase64(read.payload), key, schema);
  } catch (error) {
    console.warn('Failed to open a saved copy:', error);
    return { kind: 'unreadable', why: 'unreadable' };
  }
}

export interface LivePage {
  orgId: string;
  pageId: string;
  /** The editor of a page. Null on a canvas: it has no blocks, only shared maps. */
  editor: Editor | null;
  /** The live document of the page: the provider sends every change in it. */
  doc: Y.Doc;
  /** False when the member left the page, or its document changed, while the restore ran. */
  current: () => boolean;
}

/** The page was left, or its document changed, before the copy reached it. Nothing changed. */
export class StaleRestoreError extends Error {
  constructor() {
    super('The page changed while the restore ran: the copy was not brought back');
  }
}

export interface RestorePlan {
  /** The block keys of the page when the member compared. */
  compared: readonly string[];
  /** The block keys the page must hold afterwards. */
  chosen: readonly string[];
  /** The node of each block key. */
  originals: ReadonlyMap<string, string>;
  /** The Yjs document of the copy, if it is one. */
  copyDoc: Y.Doc | null;
}

/**
 * Bring a copy back into a live page. The present page is kept as a saved copy first: if that
 * fails, nothing changes. On a canvas the elements of the copy are added: none are removed. Returns the number of places that changed meanwhile and did not
 * take the copy (zero: all of it is in).
 * @throws WorkspaceLockedError, StaleRestoreError, or the error of the request that keeps the present page
 */
export async function restoreIntoLivePage(page: LivePage, plan: RestorePlan): Promise<number> {
  // A canvas takes the copy only through its shared maps
  if (!page.editor && !plan.copyDoc) throw new Error('A canvas restore needs the Yjs copy');
  const key = await currentWorkspaceKey();
  const request = await buildSavedCopy(
    { kind: 'device', doc: page.doc },
    key,
    deviceLabel(navigator.userAgent, new Date())
  );
  if (!request) throw new WorkspaceLockedError();
  await pagesService.storeDeviceCopy(page.orgId, page.pageId, { ...request, reason: 'RESTORE' });
  if (!page.current()) throw new StaleRestoreError();

  const skipped = page.editor
    ? putIntoPage(page.editor, plan.compared, plan.chosen, plan.originals)
    : 0;
  if (plan.copyDoc) uniteDocs(page.doc, plan.copyDoc);
  return skipped;
}

/**
 * Restore a version into a live page (LD-33.3). The server does not write the body of a SYNCED
 * page, so the browser does: the whole body becomes the version's blocks as one edit, after the
 * present page is kept as a saved copy (reason RESTORE). The annotations of an older version are
 * united: none of the page's own are removed.
 * @returns the number of places that changed meanwhile and did not take the version
 * @throws as restoreIntoLivePage
 */
export async function restoreVersionIntoLivePage(
  page: LivePage,
  version: { blocks: readonly BlockEntry[]; doc: Y.Doc | null }
): Promise<number> {
  if (!page.editor) throw new Error('A version restores only into a page with an editor');
  const now = blockEntriesOfDocument(page.editor.state.doc);
  return restoreIntoLivePage(page, {
    compared: now.map((entry) => entry.key),
    chosen: version.blocks.map((entry) => entry.key),
    originals: new Map([...version.blocks, ...now].map((entry) => [entry.key, entry.json])),
    copyDoc: version.doc,
  });
}
