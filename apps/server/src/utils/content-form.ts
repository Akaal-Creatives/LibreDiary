import { isSealedContent } from '@librediary/shared/utils';

/** Whether text of this form can be stored in the workspace. */
export function fitsWorkspace(text: string, encrypted: boolean): boolean {
  return text === '' || isSealedContent(text) === encrypted;
}

/**
 * The shared check for text that arrives from outside the editor: an encrypted
 * workspace holds envelopes only, a plain one holds no envelope.
 * @throws CONTENT_NOT_ENCRYPTED, CONTENT_FORM_MISMATCH
 */
export function assertFitsWorkspace(text: string, encrypted: boolean): void {
  if (fitsWorkspace(text, encrypted)) return;
  throw new Error(encrypted ? 'CONTENT_NOT_ENCRYPTED' : 'CONTENT_FORM_MISMATCH');
}

/**
 * The check for a writer of page content in an encrypted workspace (LD-20.1):
 * null and empty content pass, all other content must be an envelope. A plain
 * workspace is not checked, so its writers keep their behaviour.
 * @throws CONTENT_NOT_ENCRYPTED
 */
export function assertEnvelopeWhenEncrypted(
  text: string | null | undefined,
  encrypted: boolean
): void {
  if (!encrypted || text === null || text === undefined || text === '') return;
  if (!isSealedContent(text)) throw new Error('CONTENT_NOT_ENCRYPTED');
}
