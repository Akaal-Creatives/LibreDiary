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
