import { ApiError } from '@/services/api';

/** The server refused a change because the member can only view the page. */
export function isReadOnlyRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'PAGE_READ_ONLY';
}
