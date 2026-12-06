import { ApiError } from '@/services/api';

/** The server refused a change because the member can only view the page. */
/** The server refused a page body that was not made from the stored one. */
export function isStaleBodyRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'CONTENT_CHANGED' || error.code === 'REVISION_REQUIRED')
  );
}

/**
 * The page is open for live editing, so the server kept the text as an incoming
 * copy and did not apply it. The text is stored; the page is as it was.
 */
export function isIncomingCopyStored(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'STORED_AS_INCOMING_COPY';
}

/** The server refused to keep the text of an outside write: it is too large or too many wait. */
export function incomingCopyRefusal(error: unknown): 'tooLarge' | 'tooMany' | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === 'INCOMING_COPY_TOO_LARGE') return 'tooLarge';
  return error.code === 'TOO_MANY_INCOMING_COPIES' ? 'tooMany' : null;
}

/** The derived copy was made for a page that is not SYNCED, or for another history. */
export function isNotSyncedRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.code === 'PAGE_NOT_SYNCED' || isStaleBodyRefusal(error))
  );
}

/** The server refused a restore: the page is open for live editing. */
export function isLiveRestoreRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.code === 'RESTORE_IN_BROWSER' &&
    error.details?.syncState === 'SYNCED'
  );
}

export function isReadOnlyRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'PAGE_READ_ONLY';
}
