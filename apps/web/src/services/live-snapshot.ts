import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { versionsService } from './versions.service';
import { blockEntriesOfDocument } from './content-merge';

/**
 * Keep the page as it is in a saved version, when the blocks chosen would take some of its text
 * away. A choice that only adds text needs none. It throws when the version was not made, so
 * that the text is not replaced without a way back.
 */
export async function snapshotBeforeReplacing(
  orgId: string,
  pageId: string,
  doc: ProseMirrorNode,
  chosen: readonly string[]
): Promise<void> {
  const kept = new Set(chosen);
  if (blockEntriesOfDocument(doc).every((entry) => kept.has(entry.key))) return;
  await versionsService.createVersion(orgId, pageId);
}
