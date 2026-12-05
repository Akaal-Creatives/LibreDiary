/** Error codes that the offline outboxes share. */

/**
 * What the workspace check of every organisation route answers with: the user
 * left the workspace, or has no rights for the change any more. A retry cannot
 * succeed.
 */
export const WORKSPACE_REFUSALS = ['ORG_NOT_FOUND', 'NOT_ORG_MEMBER', 'INSUFFICIENT_ROLE'] as const;
