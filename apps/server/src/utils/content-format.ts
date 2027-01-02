import { randomUUID } from 'node:crypto';
import { CONTENT_FORMAT_ENVELOPE } from '@librediary/shared/utils';
import { prisma } from '../lib/prisma.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { ErrorMapping } from './errors.js';

/** The server cannot do this where it holds only sealed entries. */
export const CONTENT_FORMAT_ERROR: ErrorMapping = {
  status: 409,
  code: 'CONTENT_FORMAT_NOT_SUPPORTED',
  message: 'This is not available for the content format of the workspace. Nothing was changed.',
};

/** Whether a stored Yjs state is an envelope document: never decrypt, parse or index it. */
export function isEnvelopeState(row: { yjsFormat: number }): boolean {
  return row.yjsFormat === CONTENT_FORMAT_ENVELOPE;
}

/**
 * For a copy of a stored state inside its workspace: the server cannot make one format from
 * the other, and a page with the wrong one never opens.
 * @throws CONTENT_FORMAT_NOT_SUPPORTED
 */
export function assertFormat(
  row: { yjsState: Uint8Array | null; yjsFormat: number },
  envelopeWorkspace: boolean
): void {
  if (row.yjsState && isEnvelopeState(row) !== envelopeWorkspace) {
    throw new Error(CONTENT_FORMAT_ERROR.code);
  }
}

/** The fields of a new page that is open for live editing from the start. */
export const newLiveHistory = () => ({ syncState: 'SYNCED' as const, yjsLineage: randomUUID() });

/** Whether the live pages of a workspace are envelope documents. */
export async function isEnvelopeWorkspace(
  organizationId: string,
  db: Prisma.TransactionClient = prisma
): Promise<boolean> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { contentFormat: true },
  });
  return org?.contentFormat === CONTENT_FORMAT_ENVELOPE;
}

/**
 * For an action that reads a Yjs state on the server, or sends a readable one: a workspace
 * with envelope documents has neither.
 * @throws CONTENT_FORMAT_NOT_SUPPORTED
 */
export async function assertReadableWorkspace(
  organizationId: string,
  db: Prisma.TransactionClient = prisma
): Promise<void> {
  if (await isEnvelopeWorkspace(organizationId, db)) throw new Error(CONTENT_FORMAT_ERROR.code);
}
