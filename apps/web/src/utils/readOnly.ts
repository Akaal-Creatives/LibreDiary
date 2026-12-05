import { ApiError } from '@/services/api';

/** The server refused a change because the member can only view the page. */
/** The server refused a page body that was not made from the stored one. */
export function isStaleBodyRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'CONTENT_CHANGED' || error.code === 'REVISION_REQUIRED')
  );
}

export function isReadOnlyRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'PAGE_READ_ONLY';
}
