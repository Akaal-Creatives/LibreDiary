import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SafeUser } from '../services/session.service.js';
import type { ZodError } from 'zod';
import { KeyEpochError, sendKeyEpochError } from './key-epoch.js';

export interface ErrorMapping {
  status: number;
  code: string;
  message: string;
}

export type ErrorMap = Record<string, ErrorMapping>;

/** A member who can only view tried to change a page. */
export const PAGE_READ_ONLY_ERROR: ErrorMapping = {
  status: 403,
  code: 'PAGE_READ_ONLY',
  message: 'You can view this page but not change it',
};

/** The search index could not remove page text that must stop being searchable. */
export const SEARCH_INDEX_UNAVAILABLE_ERROR: ErrorMapping = {
  status: 503,
  code: 'SEARCH_INDEX_UNAVAILABLE',
  message: 'The search index is not available. Nothing was changed. Try again later.',
};

/** A body save was made from an older body than the stored one. */
export class PageContentChangedError extends Error {
  constructor(readonly contentRevision: number) {
    super('CONTENT_CHANGED');
  }
}

const DEFAULT_ERROR: ErrorMapping = {
  status: 500,
  code: 'INTERNAL_ERROR',
  message: 'An unexpected error occurred',
};

/**
 * Maps a service-layer error to a structured HTTP error response.
 *
 * Each route module provides its own `errorMap` that maps `Error.message`
 * strings to HTTP status codes and user-facing error details.
 * Unmapped errors fall back to 500 Internal Server Error.
 */
/**
 * Returns the authenticated user from the request.
 * Safe replacement for `request.user!` — throws if the auth
 * middleware has not run or did not attach a user.
 */
export function getAuthUser(request: FastifyRequest): SafeUser {
  if (!request.user) {
    throw new Error('UNAUTHORIZED');
  }
  return request.user;
}

export function mapServiceError(
  error: unknown,
  reply: FastifyReply,
  errorMap: ErrorMap
): FastifyReply {
  if (error instanceof KeyEpochError) return sendKeyEpochError(reply, error);
  const message = error instanceof Error ? error.message : 'Unknown error';

  const errorInfo = errorMap[message] || DEFAULT_ERROR;

  return reply.status(errorInfo.status).send({
    success: false,
    error: {
      code: errorInfo.code,
      message: errorInfo.message,
    },
  });
}

/** The answer to a request body that does not match its schema. */
export function sendValidationError(reply: FastifyReply, error: ZodError): FastifyReply {
  return reply.status(400).send({
    success: false,
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Invalid request body',
      details: error.flatten().fieldErrors,
    },
  });
}
