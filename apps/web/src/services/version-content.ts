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
    };

type OpenKey = Exclude<WorkspaceKeyState, { kind: 'locked' }>;

/** The text in the form the workspace stores. */
const stored = (html: string, key: OpenKey) =>
  key.kind === 'key' ? useEncryption().encryptContent(html, key.key) : Promise.resolve(html);

async function savedContent(html: string, key: OpenKey): Promise<VersionContent> {
  if (html !== '' && isSealedContent(html)) {
    // Ciphertext in a workspace that is no longer encrypted cannot be read
    if (key.kind !== 'key') return { kind: 'unreadable' };
    const opened = await useEncryption().decryptContent(html, key.key);
    return { kind: 'text', text: htmlText(opened), restorable: true };
  }
  const content = { kind: 'text' as const, text: htmlText(html), restorable: true };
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
  if (html !== null) {
    const htmlContent = await stored(html, key);
    return { kind: 'text', text: htmlText(html), restorable: true, htmlContent };
  }
  // Not restorable, but the words can still be copied
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return { kind: 'text', text: docText(doc), restorable: false };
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
    return savedContent(htmlContent, key);
  }
  try {
    const { state } = await versionsService.getVersionState(orgId, pageId, listed.id);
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
