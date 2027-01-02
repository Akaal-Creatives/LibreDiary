/**
 * What a version holds, and what a restore of it has to send. A version with
 * saved text is read as stored; an older one is built in the browser from its
 * state. In an encrypted workspace the text is readable only here.
 */
import * as Y from 'yjs';
import { CONTENT_FORMAT_ENVELOPE, isSealedContent } from '@librediary/shared/utils';
import type { Schema } from '@tiptap/pm/model';
import { ApiError } from '@/services/api';
import { versionsService, type PageVersion } from '@/services';
import type { VersionState } from '@/services/versions.service';
import { FIRST_KEY_EPOCH } from '@/services/workspace-key';
import {
  sealAndSend,
  workspaceEntryCipher,
  workspaceKeyOf,
  workspaceKeyState,
  WorkspaceLockedError,
} from '@/composables/useWorkspaceCipher';
import { useEncryption } from '@/composables/useEncryption';
import { yjsStateToHtml } from '@/services/yjs-to-html';
import {
  blockEntriesOfHtml,
  blockEntriesOfYjs,
  docFromState,
  type BlockEntry,
} from '@/services/content-merge';
import { readableState, SealedStateError } from '@/services/format-refusal';
import { openEnvelopeState } from '@/services/e2ee-doc';
import { docText, htmlText } from '@/utils/heldText';

export type VersionContent =
  | { kind: 'locked' }
  | { kind: 'unreadable' }
  | {
      kind: 'text';
      text: string;
      restorable: boolean;
      /** A part of the version did not open, so a restore would take that part off the page. */
      incomplete?: true;
      /**
       * The readable text that a restore must send: restoreVersion() seals it. Absent: the
       * server uses the version's text.
       */
      restoreHtml?: string;
      /**
       * The blocks of the version, for a restore in the browser into a live page. Null: no
       * schema, or the version has blocks this editor cannot place.
       */
      blocks: BlockEntry[] | null;
      /** The Yjs document of an older version: its annotations are united into the live page. */
      doc: Y.Doc | null;
    };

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
  orgId: string,
  { htmlContent: html, htmlKeyEpoch = FIRST_KEY_EPOCH }: PageVersion & { htmlContent: string },
  isPlain: boolean,
  schema: Schema | null
): Promise<VersionContent> {
  if (html !== '' && isSealedContent(html)) {
    // Ciphertext in a workspace that is no longer encrypted cannot be read
    if (isPlain) return { kind: 'unreadable' };
    const key = await workspaceKeyOf(orgId, htmlKeyEpoch);
    if (!key) return { kind: 'locked' };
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
  return !isPlain && html !== '' ? { ...content, restoreHtml: html } : content;
}

const fromBase64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

function stateContent(state: Uint8Array, schema: Schema | null): VersionContent {
  const html = schema ? yjsStateToHtml(state, schema) : null;
  if (html !== null && schema) {
    return {
      kind: 'text',
      text: htmlText(html),
      restorable: true,
      restoreHtml: html,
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

/**
 * A version with an envelope document. Its state comes first, also where it has saved text:
 * that text has no notes or drawings, and it can be behind the entries.
 */
async function sealedStateContent(
  answer: VersionState,
  orgId: string,
  schema: Schema | null
): Promise<VersionContent> {
  if (answer.yjsFormat !== CONTENT_FORMAT_ENVELOPE) throw new SealedStateError();
  const cipher = await workspaceEntryCipher(orgId, answer.yjsKeyEpoch ?? FIRST_KEY_EPOCH);
  if (!cipher) return { kind: 'locked' };
  const { doc, complete } = await openEnvelopeState(fromBase64(answer.state), cipher);
  try {
    if (complete) return stateContent(Y.encodeStateAsUpdate(doc), schema);
    return {
      kind: 'text',
      text: docText(doc),
      restorable: false,
      incomplete: true,
      blocks: null,
      doc: null,
    };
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
  const workspace = await workspaceKeyState(orgId);
  if (workspace.kind === 'locked') return { kind: 'locked' };

  const readSaved = async () => {
    const version = await versionsService.getVersion(orgId, pageId, listed.id);
    const { htmlContent } = version;
    if (typeof htmlContent !== 'string') throw new Error('A version without its saved text');
    return savedContent(orgId, { ...version, htmlContent }, workspace.kind === 'plain', schema);
  };
  const sealed = listed.yjsFormat === CONTENT_FORMAT_ENVELOPE;
  if (listed.hasSavedText && !sealed) return readSaved();
  try {
    const answer = await versionsService.getVersionState(orgId, pageId, listed.id);
    return sealed
      ? await sealedStateContent(answer, orgId, schema)
      : stateContent(fromBase64(readableState(answer)), schema);
  } catch (error) {
    // A member who cannot edit does not get the state
    const noContent =
      error instanceof ApiError &&
      ['VERSION_STATE_NOT_FOUND', 'VERSION_STATE_UNREADABLE', 'PAGE_READ_ONLY'].includes(
        error.code
      );
    if (!noContent) throw error;
    return listed.hasSavedText ? readSaved() : { kind: 'unreadable' };
  }
}

/**
 * Make a version the body of a page that is not live. The server uses the text of the version,
 * or `restoreHtml` of its content, which is sealed here in an encrypted workspace.
 * @throws WorkspaceLockedError, or as sealAndSend()
 */
export async function restoreVersion(
  orgId: string,
  pageId: string,
  versionId: string,
  { expectedRevision, restoreHtml }: { expectedRevision: number; restoreHtml?: string }
): Promise<void> {
  const send = async (text?: { htmlContent: string; keyEpoch?: number }) => {
    await versionsService.restoreVersion(orgId, pageId, versionId, { expectedRevision, ...text });
  };
  if (restoreHtml === undefined) return send();
  const workspace = await workspaceKeyState(orgId);
  switch (workspace.kind) {
    case 'plain':
      return send({ htmlContent: restoreHtml });
    case 'locked':
      throw new WorkspaceLockedError();
    case 'key':
      return sealAndSend(
        orgId,
        (key) => useEncryption().encryptContent(restoreHtml, key),
        ({ sealed, keyEpoch }) => send({ htmlContent: sealed, keyEpoch })
      );
    default: {
      const unknown: never = workspace;
      throw new Error(`Unknown workspace key state: ${JSON.stringify(unknown)}`);
    }
  }
}
