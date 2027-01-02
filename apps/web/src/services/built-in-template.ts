/**
 * A built-in template for a workspace whose pages are sealed entries (content format 2). The
 * server can neither seal its content nor store it readable, so the browser seals it and sends
 * it with the request that makes the page: no page is ever left without its content.
 */
import { workspaceEntryCipher, WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { sealEnvelopeState } from './e2ee-doc';
import { fromBase64, toBase64 } from './page-adoption';
import { templatesService } from './templates.service';
import type { WorkspaceKey } from './workspace-key';

export interface SealedTemplateState {
  sealedState: string;
  keyEpoch: number;
}

/** @throws WorkspaceLockedError */
export async function sealedBuiltInState(
  orgId: string,
  templateId: string,
  key: WorkspaceKey
): Promise<SealedTemplateState> {
  const cipher = await workspaceEntryCipher(orgId, key.keyEpoch);
  if (!cipher) throw new WorkspaceLockedError();
  const { state } = await templatesService.getBuiltInState(orgId, templateId);
  const sealed = await sealEnvelopeState(fromBase64(state), cipher);
  return { sealedState: toBase64(sealed), keyEpoch: cipher.keyEpoch };
}
