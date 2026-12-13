import { prisma } from '../../lib/prisma.js';
import type { ErrorMap } from '../../utils/errors.js';

/**
 * The organisation check for AI features that send page text to a model.
 * AI write and translate are off in an encrypted workspace, with no opt-in (D-3 (a)).
 * @throws AI_DISABLED, AI_DISABLED_ENCRYPTED
 */
export async function assertOrgTextAiAllowed(organizationId: string): Promise<void> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { aiEnabled: true, isEncrypted: true },
  });

  if (!org || !org.aiEnabled) {
    throw new Error('AI_DISABLED');
  }
  if (org.isEncrypted) {
    throw new Error('AI_DISABLED_ENCRYPTED');
  }
}

/** The errors of the organisation check and of the AI provider, shared by the text routes. */
export const TEXT_AI_ERRORS: ErrorMap = {
  AI_DISABLED_ENCRYPTED: {
    status: 403,
    code: 'AI_DISABLED_ENCRYPTED',
    message: 'AI features are not available in an end-to-end encrypted workspace',
  },
  AI_DISABLED: {
    status: 403,
    code: 'AI_DISABLED',
    message: 'AI features are disabled for this organisation',
  },
  'AI is disabled': {
    status: 403,
    code: 'AI_DISABLED',
    message: 'AI features are disabled',
  },
  'No API key configured': {
    status: 503,
    code: 'AI_NOT_CONFIGURED',
    message: 'AI service is not configured',
  },
};
