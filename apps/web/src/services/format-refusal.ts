/**
 * Actions that do not work yet for a workspace whose pages are sealed entries (content format
 * 2): the server refuses them, or its answer holds sealed entries where the caller needs text.
 */
import { CONTENT_FORMAT_READABLE } from '@librediary/shared/utils';
import { i18n } from '@/i18n';
import { isApiError } from './api';

export class SealedStateError extends Error {
  constructor() {
    super('The state holds sealed entries, and this action cannot open them');
    this.name = 'SealedStateError';
  }
}

/**
 * The bytes of a state that may go into a readable document. Sealed entries would make it look
 * empty.
 * @throws SealedStateError
 */
export function readableState(answer: { state: string; yjsFormat?: number }): string {
  if ((answer.yjsFormat ?? CONTENT_FORMAT_READABLE) !== CONTENT_FORMAT_READABLE) {
    throw new SealedStateError();
  }
  return answer.state;
}

/** What to tell the member about such a refusal, or null for any other error. */
export function formatRefusal(error: unknown): string | null {
  const refused =
    error instanceof SealedStateError || isApiError(error, 'CONTENT_FORMAT_NOT_SUPPORTED');
  return refused ? i18n.global.t('sealedSync.notSupported') : null;
}
