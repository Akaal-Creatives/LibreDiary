import { prisma } from '../../lib/prisma.js';

/**
 * The workspace view of saved copies (PageContentBackup rows) for an owner or admin: a summary,
 * and the one delete that a person starts. No job and no start-up step deletes a saved copy
 * (D-24). The route checks the role. These functions trust the organisation id they receive.
 */

export interface WaitingPage {
  id: string;
  title: string;
  updatedAt: string;
}

export interface SavedCopiesSummary {
  /** All rows of the workspace, incoming copies included. */
  count: number;
  /** Bytes of the stored payloads. */
  totalBytes: number;
  /** Pages that wait for a member to choose between two copies (LD-34.2). */
  waitingPages: WaitingPage[];
}

/** A full ISO 8601 UTC time, as the API takes every time. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

/**
 * The cut-off date of a delete. A missing, malformed or future value is refused: a delete
 * must never widen to every copy because of a bad value.
 * @throws INVALID_DATE
 */
export function parseCutoff(value: unknown, now: Date = new Date()): Date {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) throw new Error('INVALID_DATE');
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() > now.getTime()) {
    throw new Error('INVALID_DATE');
  }
  return date;
}

export async function getSavedCopiesSummary(orgId: string): Promise<SavedCopiesSummary> {
  const [totals, waiting] = await Promise.all([
    // The size is measured in the database: the payloads are never loaded
    prisma.$queryRaw<{ count: bigint; totalBytes: bigint | null }[]>`
      SELECT COUNT(*) AS "count", SUM(octet_length("payload")) AS "totalBytes"
      FROM "PageContentBackup"
      WHERE "organizationId" = ${orgId}`,
    prisma.page.findMany({
      where: { organizationId: orgId, syncState: 'NEEDS_CHOICE', trashedAt: null },
      select: { id: true, title: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
    }),
  ]);
  const row = totals[0];
  if (!row) throw new Error('An aggregate query returned no row');

  return {
    count: Number(row.count),
    totalBytes: Number(row.totalBytes ?? 0),
    waitingPages: waiting.map((page) => ({
      id: page.id,
      title: page.title,
      updatedAt: page.updatedAt.toISOString(),
    })),
  };
}

/**
 * Delete the saved copies of the workspace made before the cut-off. A pending incoming copy
 * waits for a member and is never deleted here. Returns the number of deleted rows.
 */
export async function deleteSavedCopiesBefore(orgId: string, before: Date): Promise<number> {
  const { count } = await prisma.pageContentBackup.deleteMany({
    where: { organizationId: orgId, pending: false, createdAt: { lt: before } },
  });
  return count;
}

/** A saved copy in an export file. The payload keeps its stored form: ciphertext stays ciphertext. */
export interface ExportedSavedCopy {
  id: string;
  organizationId: string;
  pageId: string;
  kind: string;
  reason: string;
  payloadFormat: string;
  /** Base64 of the stored bytes. */
  payload: string;
  contentHash: string;
  pending: boolean;
  deviceLabel: string | null;
  createdById: string;
  createdAt: string;
}

/** Stored forms that no reader of an export can open without a key. */
const ENCRYPTED_FORMATS: readonly string[] = ['HTML_ENVELOPE', 'YJS_CLIENT_ENCRYPTED', 'YJS_LDYE'];

/** The manifest note of an export whose page content is encrypted (LD-20.1). */
export const ENCRYPTED_CONTENT_NOTE =
  'Page content of an encrypted workspace is ciphertext. Saved copies in the form HTML_ENVELOPE ' +
  'or YJS_CLIENT_ENCRYPTED need the workspace key. YJS_LDYE needs the server key.';

export function hasEncryptedCopy(copies: readonly ExportedSavedCopy[]): boolean {
  return copies.some((copy) => ENCRYPTED_FORMATS.includes(copy.payloadFormat));
}

/** Saved copies for an organisation backup or a personal data export. */
export async function savedCopiesForExport(
  where: { organizationId: string } | { createdById: string }
): Promise<ExportedSavedCopy[]> {
  const rows = await prisma.pageContentBackup.findMany({
    // A backup leaves out trashed pages, so it leaves out their copies too
    where: 'organizationId' in where ? { ...where, page: { trashedAt: null } } : where,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      organizationId: true,
      pageId: true,
      kind: true,
      reason: true,
      payloadFormat: true,
      payload: true,
      contentHash: true,
      pending: true,
      deviceLabel: true,
      createdById: true,
      createdAt: true,
    },
  });
  return rows.map((row) => ({
    ...row,
    payload: Buffer.from(row.payload).toString('base64'),
    createdAt: row.createdAt.toISOString(),
  }));
}
