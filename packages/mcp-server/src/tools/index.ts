/**
 * Shared utilities for MCP tools.
 */

import { LibreDiaryApiError } from '../client/api-client.js';

export interface ToolResult {
  [x: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** Error codes that get their own wording for the person who reads the tool result. */
const PLAIN_MESSAGES: Partial<Record<string, string>> = {
  PAGE_READ_ONLY: 'you can view this page but not change it',
  CONTENT_CHANGED: 'the page changed since you read it; read it again. Nothing was saved',
  REVISION_REQUIRED:
    'Nothing was saved. Read the page with pages_get, then send its contentRevision as expectedRevision',
};

/** Details that would invite a retry without a new read of the page. */
const HIDDEN_DETAILS = new Set(['CONTENT_CHANGED']);

/**
 * Standard error handler for tool callbacks.
 * Converts API errors to user-friendly MCP tool error responses.
 */
export function handleToolError(error: unknown): ToolResult {
  if (error instanceof LibreDiaryApiError) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: error.code,
              message: PLAIN_MESSAGES[error.code] ?? error.message,
              status: error.status,
              ...(error.details && !HIDDEN_DETAILS.has(error.code)
                ? { details: error.details }
                : {}),
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  const message = error instanceof Error ? error.message : 'An unexpected error occurred';

  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

export { registerPageTools } from './pages.js';
export { registerDatabaseTools } from './databases.js';
export { registerOrganisationTools } from './organisations.js';
export { registerSearchTools } from './search.js';
export { registerFileTools } from './files.js';
