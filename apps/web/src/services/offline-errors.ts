/** Errors that the offline outboxes share. */
import { ApiError } from './api';

/**
 * What the workspace check of every organisation route answers with: the user
 * left the workspace, or has no rights for the change any more. A retry cannot
 * succeed.
 */
export const WORKSPACE_REFUSALS = ['ORG_NOT_FOUND', 'NOT_ORG_MEMBER', 'INSUFFICIENT_ROLE'] as const;

const RETRY_LATER = new Set(['NETWORK_ERROR', 'RATE_LIMIT_EXCEEDED']);

/**
 * Whether the same change can be saved later: the server was not reached, or it
 * refused the request for the number of requests only. The change is then queued.
 */
export function canSaveLater(error: unknown): boolean {
  return error instanceof ApiError && RETRY_LATER.has(error.code);
}

/** Whether the server refused the request for the number of requests only. */
export function isRateLimited(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'RATE_LIMIT_EXCEEDED';
}
