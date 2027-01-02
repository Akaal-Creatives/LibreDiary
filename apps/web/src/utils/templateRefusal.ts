import { i18n } from '@/i18n';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { formatRefusal } from '@/services/format-refusal';

/** What to tell the member when a template gave no page, or null for an error with no reason. */
export function templateRefusal(error: unknown): string | null {
  if (error instanceof WorkspaceLockedError) return i18n.global.t('templates.locked');
  return formatRefusal(error);
}
