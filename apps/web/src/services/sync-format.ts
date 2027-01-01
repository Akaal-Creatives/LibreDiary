/** How the pages of a workspace sync, and where this device keeps their copies. No Vue. */
import type { Organization } from '@librediary/shared';
import {
  CONTENT_FORMAT_ENVELOPE,
  CONTENT_FORMAT_READABLE,
  ENVELOPE_NAME_SUFFIX,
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
 * format then cannot be sent, replaced or deleted in its place.
 */
export function copyLineage(format: SyncFormat, lineage: string): string {
  return format === 'envelope' ? `${lineage}~${ENVELOPE_NAME_SUFFIX}` : lineage;
}

/** copyLineage() for the workspace that is open now, if it is known. */
export function copyLineageIn(org: Organization | null | undefined, lineage: string): string {
  return org ? copyLineage(syncFormatOf(org), lineage) : lineage;
}
