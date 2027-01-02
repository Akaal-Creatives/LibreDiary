import { createHash } from 'node:crypto';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/index.js';
import { PageContentChangedError } from '../../utils/errors.js';
import { FIRST_KEY_EPOCH, holdKey } from '../../utils/key-epoch.js';
import { assertFitsWorkspace } from '../../utils/content-form.js';
import { isSealedContent } from '@librediary/shared/utils';
import { logger } from '../../lib/logger.js';
import { assertCanChange } from '../permissions/permissions.service.js';
import { announceToOpenPage } from '../collaboration/live-notifier.js';

export interface IncomingCopyInput {
  organizationId: string;
  pageId: string;
  userId: string;
  /** The text the caller sent: null clears the body, which is kept as an empty text. */
  htmlContent: string | null;
  encrypted: boolean;
  /** The number of the workspace key that sealed the text, as the caller checked it. */
  keyEpoch: number | undefined;
  /** The revision the caller checked: a re-adoption since then moved it. */
  contentRevision: number;
  /** Quick capture says so: its text is "add this to the page", not a replacement. */
  source?: 'quick-capture';
}

type IncomingReason = 'EXTERNAL_WRITE' | 'QUICK_CAPTURE';

/** What a member sees as the source of a copy. */
export type IncomingSource = 'external' | 'quick-capture';

function sourceOf(reason: string): IncomingSource {
  return reason === 'QUICK_CAPTURE' ? 'quick-capture' : 'external';
}

/**
 * Keep text that an outside client wrote to a SYNCED page. It is not applied: the
 * Yjs state is the body of the page, so the text waits as a pending incoming
 * copy until a member accepts or drops it. The same text twice is one copy.
 * One transaction under a lock on the page row: the state is read again, the
 * limit of pending copies is counted, and the row is written.
 * @throws CONTENT_NOT_ENCRYPTED, CONTENT_FORM_MISMATCH, INCOMING_COPY_TOO_LARGE,
 *   TOO_MANY_INCOMING_COPIES, PageContentChangedError (the page is not SYNCED now)
 */
export async function storeIncomingCopy(input: IncomingCopyInput): Promise<void> {
  const reason: IncomingReason =
    input.source === 'quick-capture' ? 'QUICK_CAPTURE' : 'EXTERNAL_WRITE';
  const { organizationId, pageId, userId, encrypted } = input;
  const text = input.htmlContent ?? '';

  assertFitsWorkspace(text, encrypted);
  const payload = Buffer.from(text, 'utf8');
  if (payload.byteLength > env.INCOMING_COPY_MAX_BYTES) {
    throw new Error('INCOMING_COPY_TOO_LARGE');
  }
  const contentHash = createHash('sha256').update(payload).digest('hex');

  const becamePending = await prisma.$transaction(async (tx) => {
    if (encrypted) await holdKey(tx, organizationId, input.keyEpoch ?? FIRST_KEY_EPOCH);
    // FOR UPDATE holds the row, so that two copies cannot both pass the count
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Page"
      WHERE "id" = ${pageId} AND "organizationId" = ${organizationId}
        AND "syncState" = 'SYNCED' AND "trashedAt" IS NULL
        AND "contentRevision" = ${input.contentRevision}
      FOR UPDATE`;
    if (locked.length === 0) throw new PageContentChangedError(input.contentRevision);

    const key = { pageId, kind: 'INCOMING_HTML' as const, contentHash };
    const existing = await tx.pageContentBackup.findUnique({
      where: { pageId_kind_contentHash: key },
    });
    // A repeat of a copy that waits is answered as stored, also at the limit. A capture
    // keeps its meaning when the same text came from outside before
    if (existing?.pending) {
      if (reason === 'QUICK_CAPTURE' && existing.reason !== 'QUICK_CAPTURE') {
        await tx.pageContentBackup.update({ where: { id: existing.id }, data: { reason } });
      }
      return false;
    }

    const pending = await tx.pageContentBackup.count({
      where: { pageId, kind: 'INCOMING_HTML', pending: true },
    });
    if (pending >= env.INCOMING_COPY_MAX_PENDING) throw new Error('TOO_MANY_INCOMING_COPIES');

    await tx.pageContentBackup.upsert({
      where: { pageId_kind_contentHash: key },
      create: {
        organizationId,
        ...key,
        reason,
        payloadFormat: text !== '' && isSealedContent(text) ? 'HTML_ENVELOPE' : 'HTML_PLAIN',
        payload,
        keyEpoch: input.keyEpoch,
        pending: true,
        createdById: userId,
      },
      // The same text again after it was settled waits again
      update: { pending: true, reason, claimedById: null, claimedAt: null },
    });
    return true;
  });

  if (becamePending) {
    // A failure to tell the browsers never fails the write: they ask again on open
    try {
      announceToOpenPage({ organizationId, pageId }, { type: 'incoming-copy' });
    } catch (error) {
      logger.warn(error, '[incoming-copy] could not announce a copy for page %s', pageId);
    }
  }
}

// ===========================================
// SETTLING A PENDING COPY (LD-35.2)
// ===========================================

export interface PendingIncomingCopy {
  id: string;
  source: IncomingSource;
  createdAt: string;
  /** The text as stored: an envelope in an encrypted workspace. */
  htmlContent: string;
  /** The workspace key that sealed the text. It says nothing about a readable text. */
  keyEpoch: number;
  contentRevision: number;
}

const leaseCutoff = () => new Date(Date.now() - env.INCOMING_COPY_CLAIM_LEASE_SECONDS * 1000);

/** The page must be SYNCED and in this organisation, and the member must be able to edit it. */
async function syncedPageFor(orgId: string, pageId: string, userId: string) {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId: orgId },
    select: { syncState: true, trashedAt: true, contentRevision: true },
  });
  if (!page) throw new Error('PAGE_NOT_FOUND');
  await assertCanChange(orgId, [pageId], userId);
  if (page.trashedAt || page.syncState !== 'SYNCED') throw new Error('PAGE_NOT_SYNCED');
  return page;
}

/**
 * The copies that wait for a member of this page: not claimed, or claimed by this member,
 * or claimed so long ago that the claim ended. Oldest first.
 * @throws PAGE_NOT_FOUND, PAGE_READ_ONLY, PAGE_NOT_SYNCED
 */
export async function listIncomingCopies(
  orgId: string,
  pageId: string,
  userId: string
): Promise<PendingIncomingCopy[]> {
  const page = await syncedPageFor(orgId, pageId, userId);
  const rows = await prisma.pageContentBackup.findMany({
    where: {
      pageId,
      organizationId: orgId,
      kind: 'INCOMING_HTML',
      pending: true,
      OR: [{ claimedAt: null }, { claimedAt: { lt: leaseCutoff() } }, { claimedById: userId }],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map((row) => ({
    id: row.id,
    source: sourceOf(row.reason),
    createdAt: row.createdAt.toISOString(),
    htmlContent: Buffer.from(row.payload).toString('utf8'),
    keyEpoch: row.keyEpoch,
    contentRevision: page.contentRevision,
  }));
}

/**
 * Take a pending copy to apply it. One conditional update: of two members who ask at
 * the same moment, one gets the copy and the other gets INCOMING_COPY_TAKEN, with no text.
 * @throws PAGE_NOT_FOUND, PAGE_READ_ONLY, PAGE_NOT_SYNCED, INCOMING_COPY_TAKEN
 */
export async function claimIncomingCopy(
  orgId: string,
  pageId: string,
  copyId: string,
  userId: string
): Promise<Pick<PendingIncomingCopy, 'id' | 'source' | 'htmlContent' | 'keyEpoch'>> {
  await syncedPageFor(orgId, pageId, userId);
  const { count } = await prisma.pageContentBackup.updateMany({
    where: {
      id: copyId,
      pageId,
      organizationId: orgId,
      kind: 'INCOMING_HTML',
      pending: true,
      // Not the claimant either: a second tab of the same member must not apply it again
      OR: [{ claimedAt: null }, { claimedAt: { lt: leaseCutoff() } }],
    },
    data: { claimedById: userId, claimedAt: new Date() },
  });
  if (count !== 1) throw new Error('INCOMING_COPY_TAKEN');
  const row = await prisma.pageContentBackup.findUniqueOrThrow({ where: { id: copyId } });
  return {
    id: row.id,
    source: sourceOf(row.reason),
    htmlContent: Buffer.from(row.payload).toString('utf8'),
    keyEpoch: row.keyEpoch,
  };
}

/**
 * End a claim. `applied`: the text is in the page; the row stays as a saved copy and is no
 * longer pending. `released`: the member did not apply it; it waits for the next member.
 * Only the member who holds the claim may settle.
 * @throws PAGE_NOT_FOUND, PAGE_READ_ONLY, PAGE_NOT_SYNCED, INCOMING_COPY_TAKEN
 */
export async function settleIncomingCopy(
  orgId: string,
  pageId: string,
  copyId: string,
  userId: string,
  result: 'applied' | 'released'
): Promise<void> {
  await syncedPageFor(orgId, pageId, userId);
  const { count } = await prisma.pageContentBackup.updateMany({
    where: {
      id: copyId,
      pageId,
      organizationId: orgId,
      kind: 'INCOMING_HTML',
      pending: true,
      claimedById: userId,
    },
    data: result === 'applied' ? { pending: false } : { claimedById: null, claimedAt: null },
  });
  if (count !== 1) throw new Error('INCOMING_COPY_TAKEN');
}
