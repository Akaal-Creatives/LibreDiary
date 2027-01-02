/** How the pages of a workspace sync, and where this device keeps their copies. No Vue. */
import type { Organization } from '@librediary/shared';
import {
  CONTENT_FORMAT_ENVELOPE,
  CONTENT_FORMAT_READABLE,
  envelopeNameSuffix,
} from '@librediary/shared/utils';

/** `unknown`: a newer server set a format that this version of the app cannot handle. */
export type SyncFormat = 'readable' | 'envelope' | 'unknown';

export function syncFormatOf(org: Pick<Organization, 'contentFormat'>): SyncFormat {
  switch (org.contentFormat ?? CONTENT_FORMAT_READABLE) {
    case CONTENT_FORMAT_READABLE:
      return 'readable';
    case CONTENT_FORMAT_ENVELOPE:
      return 'envelope';
    default:
      return 'unknown';
  }
}

/**
 * The history under which this device keeps the copy of a live page, and its base. An envelope
 * document never has the name of a readable copy: a copy from before the workspace changed its
 * format then cannot be sent, replaced or deleted in its place. The same holds for the key: the
 * entries of two keys are never in one document, so each key has a copy of its own.
 * @param keyEpoch the number of the key that seals the entries, or null for a readable document
 */
export function copyLineage(lineage: string, keyEpoch: number | null): string {
  return keyEpoch === null ? lineage : `${lineage}~${envelopeNameSuffix(keyEpoch)}`;
}
