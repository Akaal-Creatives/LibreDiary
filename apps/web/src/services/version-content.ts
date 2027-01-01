/**
 * What a version holds, and what a restore of it has to send. A version with
 * saved text is read as stored; an older one is built in the browser from its
 * state. In an encrypted workspace the text is readable only here.
 */
import * as Y from 'yjs';
import { isSealedContent } from '@librediary/shared/utils';
import type { Schema } from '@tiptap/pm/model';
import { ApiError } from '@/services/api';
import { versionsService, type PageVersion } from '@/services';
import { currentWorkspaceKey, type WorkspaceKeyState } from '@/composables/useWorkspaceCipher';
import { useEncryption } from '@/composables/useEncryption';
import { yjsStateToHtml } from '@/services/yjs-to-html';
import {
  blockEntriesOfHtml,
  blockEntriesOfYjs,
  docFromState,
  type BlockEntry,
} from '@/services/content-merge';
import { readableState } from '@/services/format-refusal';
import { docText, htmlText } from '@/utils/heldText';

export type VersionContent =
  | { kind: 'locked' }
  | { kind: 'unreadable' }
  | {
      kind: 'text';
      text: string;
      restorable: boolean;
      /** What the restore sends. Absent: the server uses the version's text. */
      htmlContent?: string;
      /**
       * The blocks of the version, for a restore in the browser into a live page. Null: no
       * schema, or the version has blocks this editor cannot place.
       */
      blocks: BlockEntry[] | null;
      /** The Yjs document of an older version: its annotations are united into the live page. */
      doc: Y.Doc | null;
    };

type OpenKey = Exclude<WorkspaceKeyState, { kind: 'locked' }>;

/** The text in the form the workspace stores. */
const stored = (html: string, key: OpenKey) =>
  key.kind === 'key' ? useEncryption().encryptContent(html, key.key) : Promise.resolve(html);

/** The blocks of a version, or null when this editor cannot place them. */
function blocksOf(read: () => BlockEntry[]): BlockEntry[] | null {
  try {
    return read();
  } catch (error) {
    console.warn('A version has blocks this editor cannot place:', error);
    return null;
  }
}

const htmlBlocks = (html: string, schema: Schema | null) =>
  schema ? blocksOf(() => blockEntriesOfHtml(html, schema)) : null;

/**
 * What a live page needs of an older version: its blocks, and its document for the
 * annotations. Both or neither: a document whose blocks cannot be placed is not kept.
 */
function forLive(
  state: Uint8Array,
  schema: Schema
): { blocks: BlockEntry[] | null; doc: Y.Doc | null } {
  let doc: Y.Doc;
  try {
    doc = docFromState(state);
  } catch (error) {
    console.warn('A version state cannot be merged:', error);
    return { blocks: null, doc: null };
  }
  const blocks = blocksOf(() => blockEntriesOfYjs(doc, schema));
  if (blocks) return { blocks, doc };
  doc.destroy();
  return { blocks: null, doc: null };
}

async function savedContent(
  html: string,
  key: OpenKey,
  schema: Schema | null
): Promise<VersionContent> {
  if (html !== '' && isSealedContent(html)) {
    // Ciphertext in a workspace that is no longer encrypted cannot be read
    if (key.kind !== 'key') return { kind: 'unreadable' };
    const opened = await useEncryption().decryptContent(html, key.key);
    return {
      kind: 'text',
      text: htmlText(opened),
      restorable: true,
      blocks: htmlBlocks(opened, schema),
      doc: null,
    };
  }
  const content = {
    kind: 'text' as const,
    text: htmlText(html),
    restorable: true,
    blocks: htmlBlocks(html, schema),
    doc: null,
  };
  // Readable text from before the encryption: the server must not store it
  if (key.kind === 'key' && html !== '') {
    return { ...content, htmlContent: await stored(html, key) };
  }
  return content;
}

const fromBase64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

async function stateContent(
  state: Uint8Array,
  key: OpenKey,
  schema: Schema | null
): Promise<VersionContent> {
  const html = schema ? yjsStateToHtml(state, schema) : null;
  if (html !== null && schema) {
    const htmlContent = await stored(html, key);
    return {
      kind: 'text',
      text: htmlText(html),
      restorable: true,
      htmlContent,
      ...forLive(state, schema),
    };
  }
  // Not restorable, but the words can still be copied
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return { kind: 'text', text: docText(doc), restorable: false, blocks: null, doc: null };
  } finally {
    doc.destroy();
  }
}

export async function readVersionContent(
  orgId: string,
  pageId: string,
  listed: PageVersion,
  schema: Schema | null
): Promise<VersionContent> {
  const key = await currentWorkspaceKey();
  if (key.kind === 'locked') return { kind: 'locked' };

  if (listed.hasSavedText) {
    const { htmlContent } = await versionsService.getVersion(orgId, pageId, listed.id);
    if (typeof htmlContent !== 'string') throw new Error('A version without its saved text');
    return savedContent(htmlContent, key, schema);
  }
  try {
    const state = readableState(await versionsService.getVersionState(orgId, pageId, listed.id));
    return await stateContent(fromBase64(state), key, schema);
  } catch (error) {
    const noContent =
      error instanceof ApiError &&
      ['VERSION_STATE_NOT_FOUND', 'VERSION_STATE_UNREADABLE'].includes(error.code);
    if (noContent) return { kind: 'unreadable' };
    // A member who cannot edit does not get the state
    if (error instanceof ApiError && error.code === 'PAGE_READ_ONLY') {
      return { kind: 'unreadable' };
    }
    throw error;
  }
}
