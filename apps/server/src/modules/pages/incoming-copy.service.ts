import { createHash } from 'node:crypto';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/index.js';
import { PageContentChangedError } from '../../utils/errors.js';
import { assertFitsWorkspace } from '../../utils/content-form.js';
import { isSealedContent } from '@librediary/shared/utils';

export interface IncomingCopyInput {
  organizationId: string;
  pageId: string;
  userId: string;
  /** The text the caller sent: null clears the body, which is kept as an empty text. */
  htmlContent: string | null;
  encrypted: boolean;
  /** The revision the caller checked: a re-adoption since then moved it. */
  contentRevision: number;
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
  const { organizationId, pageId, userId, encrypted } = input;
  const text = input.htmlContent ?? '';

  assertFitsWorkspace(text, encrypted);
  const payload = Buffer.from(text, 'utf8');
  if (payload.byteLength > env.INCOMING_COPY_MAX_BYTES) {
    throw new Error('INCOMING_COPY_TOO_LARGE');
  }
  const contentHash = createHash('sha256').update(payload).digest('hex');

  await prisma.$transaction(async (tx) => {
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
    // A repeat of a copy that waits is answered as stored, also at the limit
    if (existing?.pending) return;

    const pending = await tx.pageContentBackup.count({
      where: { pageId, kind: 'INCOMING_HTML', pending: true },
    });
    if (pending >= env.INCOMING_COPY_MAX_PENDING) throw new Error('TOO_MANY_INCOMING_COPIES');

    await tx.pageContentBackup.upsert({
      where: { pageId_kind_contentHash: key },
      create: {
        organizationId,
        ...key,
        reason: 'EXTERNAL_WRITE',
        payloadFormat: text !== '' && isSealedContent(text) ? 'HTML_ENVELOPE' : 'HTML_PLAIN',
        payload,
        pending: true,
        createdById: userId,
      },
      // The same text again after it was settled waits again
      update: { pending: true },
    });
  });
}
