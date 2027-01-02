/**
 * The work of the upgrade to content format 2, one item at a time: give the browser an item that
 * is not converted, and take it back sealed with the present key.
 *
 * The server cannot judge what a browser sealed. It makes sure of what it can see: that the item
 * is the one the browser read, that each body it had comes back, and that only sealed bytes are
 * stored. The old form goes in the same transaction that stores the new one.
 */
import { createHash, randomUUID } from 'node:crypto';
import { CONTENT_FORMAT_ENVELOPE, isSealedContent } from '@librediary/shared/utils';
import { env } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { isEnvelopeState } from '../../utils/content-format.js';
import { FIRST_KEY_EPOCH, KeyEpochError } from '../../utils/key-epoch.js';
import { assertNewEnvelope, EnvelopeRefusal } from '../collaboration/envelope-guard.js';
import { flushLoadedDocument } from '../collaboration/hocuspocus.js';
import { decryptYjsState, isEncryptedYjsState } from '../collaboration/yjs-encrypt.js';
import { listUnconverted, type UnconvertedItem, type UpgradeKind } from './upgrade-items.js';
import { assertUpgradeOn } from './upgrade.service.js';

/** Files have routes of their own: their bytes are not in the database. */
export type RowKind = Exclude<UpgradeKind, 'FILE'>;

const LIST_LIMIT = 200;

export interface ItemToConvert {
  kind: RowKind;
  id: string;
  /** Names the stored item as it is now. The submit sends it back. */
  digest: string;
  /** The saved text as stored: sealed with the key of htmlKeyEpoch, or readable. */
  htmlContent: string | null;
  htmlKeyEpoch: number;
  /** Base64. For yjsFormat 1 without the encryption of the server. */
  yjsState: string | null;
  yjsFormat: number;
  yjsKeyEpoch: number;
  /** The server could not open the state under its own key. */
  stateUnreadable?: true;
  /** Pages only. */
  type?: string;
  syncState?: string;
  /** Saved copies only: their one body is in htmlContent or in yjsState. */
  payloadFormat?: string;
}

export interface ConvertedItem {
  digest: string;
  keyEpoch?: number;
  /** The saved text, sealed. Needed when the item has one. */
  htmlContent?: string;
  /** An envelope document, or the sealed state of a saved copy. Needed when the item has one. */
  yjsState?: Uint8Array;
  /** Pages: the two bodies differ, and a member has to choose later. */
  needsChoice?: boolean;
  /** Versions and templates: the two bodies differ, and the app goes on to show the text. */
  savedTextIsBody?: boolean;
}

/** A row of any of the four tables, in one shape. */
interface StoredItem {
  htmlContent: string | null;
  htmlKeyEpoch: number;
  yjsState: Uint8Array | null;
  yjsFormat: number;
  yjsKeyEpoch: number;
  /** Pages and templates: the upgrade is no edit, so the time of the last one stays. */
  updatedAt?: Date;
  page?: { type: string; syncState: string; yjsLineage: string | null };
  copy?: { payloadFormat: string; contentHash: string };
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hasBytes = (state: Uint8Array | null): state is Uint8Array => !!state && state.byteLength > 0;

interface OpenedState {
  bytes: Buffer | null;
  /** The server could not open it under its own key. */
  unreadable: boolean;
}

/** The state without the encryption of the server. Entries of a browser stay as they are. */
function openState(item: StoredItem, organizationId: string, name: string): OpenedState {
  if (!hasBytes(item.yjsState)) return { bytes: null, unreadable: false };
  const stored = Buffer.from(item.yjsState);
  if (isEnvelopeState(item) || !isEncryptedYjsState(stored)) {
    return { bytes: stored, unreadable: false };
  }
  try {
    return { bytes: decryptYjsState(stored, organizationId), unreadable: false };
  } catch (error) {
    logger.warn(error, '[upgrade] cannot open the state of %s', name);
    return { bytes: null, unreadable: true };
  }
}

/**
 * Of the opened state: each store of an open page encrypts it again, and the stored bytes then
 * differ with no edit. Such a page could never be converted.
 */
function digestOf(item: StoredItem, state: OpenedState): string {
  const bytes = state.unreadable ? item.yjsState : state.bytes;
  return sha256(
    JSON.stringify([
      item.htmlContent === null ? null : sha256(item.htmlContent),
      item.htmlKeyEpoch,
      bytes === null ? null : sha256(bytes),
      state.unreadable,
      item.yjsFormat,
      item.yjsKeyEpoch,
      item.page?.syncState ?? item.copy?.payloadFormat ?? null,
    ])
  );
}

/**
 * Hold the running upgrade for one step of it. The admin has to hold the present key: without it
 * nobody can convert, and the routes give out content that the admin could not open.
 * @throws UPGRADE_NOT_RUNNING, 'You do not hold the key of this workspace'
 */
export async function lockRunningUpgrade(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string
): Promise<number> {
  // FOR SHARE: items are converted side by side, and the finish waits for each
  const [org] = await tx.$queryRaw<{ keyEpoch: number }[]>`
    SELECT "keyEpoch" FROM "Organization"
    WHERE "id" = ${organizationId} AND "isEncrypted"
      AND "contentUpgradeStartedAt" IS NOT NULL AND "contentUpgradedAt" IS NULL
    FOR SHARE`;
  if (!org) throw new Error('UPGRADE_NOT_RUNNING');
  const share = await tx.workspaceKeyShare.findFirst({
    where: { organizationId, userId, keyEpoch: org.keyEpoch },
    select: { id: true },
  });
  if (!share) throw new Error('You do not hold the key of this workspace');
  return org.keyEpoch;
}

/** The row of an item of this workspace, held until the transaction ends. */
async function lockItem(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kind: RowKind,
  id: string
): Promise<StoredItem | null> {
  switch (kind) {
    case 'PAGE': {
      await tx.$queryRaw`SELECT "id" FROM "Page" WHERE "id" = ${id} FOR UPDATE`;
      const row = await tx.page.findFirst({ where: { id, organizationId } });
      return row && { ...row, page: row };
    }
    case 'VERSION':
      await tx.$queryRaw`SELECT "id" FROM "PageVersion" WHERE "id" = ${id} FOR UPDATE`;
      return tx.pageVersion.findFirst({ where: { id, page: { organizationId } } });
    case 'TEMPLATE':
      await tx.$queryRaw`SELECT "id" FROM "Template" WHERE "id" = ${id} FOR UPDATE`;
      return tx.template.findFirst({ where: { id, organizationId, isBuiltIn: false } });
    case 'SAVED_COPY': {
      await tx.$queryRaw`SELECT "id" FROM "PageContentBackup" WHERE "id" = ${id} FOR UPDATE`;
      const row = await tx.pageContentBackup.findFirst({ where: { id, organizationId } });
      return row && copyAsItem(row);
    }
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown kind of item ${String(unknown)}`);
    }
  }
}

function copyAsItem(row: {
  payload: Uint8Array;
  payloadFormat: string;
  contentHash: string;
  keyEpoch: number;
}): StoredItem {
  const isText = row.payloadFormat === 'HTML_PLAIN' || row.payloadFormat === 'HTML_ENVELOPE';
  return {
    htmlContent: isText ? Buffer.from(row.payload).toString('utf8') : null,
    htmlKeyEpoch: row.keyEpoch,
    yjsState: isText ? null : row.payload,
    yjsFormat: row.payloadFormat === 'YJS_CLIENT_ENCRYPTED' ? CONTENT_FORMAT_ENVELOPE : 1,
    yjsKeyEpoch: row.keyEpoch,
    copy: row,
  };
}

/** @throws ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED */
export async function lockUnconverted(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kind: RowKind,
  id: string
): Promise<StoredItem> {
  const item = await lockItem(tx, organizationId, kind, id);
  if (!item) throw new Error('ITEM_NOT_FOUND');
  const [open] = await listUnconverted(organizationId, kind, { limit: 1, id }, tx);
  // Negative space: a converted item is never given out here, and never written again
  if (!open) throw new Error('ITEM_ALREADY_CONVERTED');
  return item;
}

/**
 * The next items of a kind that are not converted.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING
 */
export async function listItems(
  organizationId: string,
  userId: string,
  kind: UpgradeKind,
  afterId?: string
): Promise<UnconvertedItem[]> {
  assertUpgradeOn();
  return prisma.$transaction(async (tx) => {
    await lockRunningUpgrade(tx, organizationId, userId);
    return listUnconverted(organizationId, kind, { limit: LIST_LIMIT, afterId }, tx);
  });
}

/**
 * One item for the browser to convert. It goes by the role in the workspace, not by page rights:
 * also for a page in the trash, and for the private copy of a member's device. The app never
 * shows what it reads here.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED
 */
export async function readItem(
  organizationId: string,
  userId: string,
  kind: RowKind,
  id: string
): Promise<ItemToConvert> {
  assertUpgradeOn();
  const item = await prisma.$transaction(async (tx) => {
    await lockRunningUpgrade(tx, organizationId, userId);
    return lockUnconverted(tx, organizationId, kind, id);
  });

  const state = openState(item, organizationId, `${kind} ${id}`);
  return {
    kind,
    id,
    digest: digestOf(item, state),
    htmlContent: item.htmlContent,
    htmlKeyEpoch: item.htmlKeyEpoch,
    yjsState: state.bytes && state.bytes.toString('base64'),
    yjsFormat: item.yjsFormat,
    yjsKeyEpoch: item.yjsKeyEpoch,
    ...(state.unreadable && { stateUnreadable: true as const }),
    ...(item.page && { type: item.page.type, syncState: item.page.syncState }),
    ...(item.copy && { payloadFormat: item.copy.payloadFormat }),
  };
}

const refused = (why: string) => new Error('ITEM_REFUSED', { cause: why });

/** Each body that the item has comes back, sealed. A lost one would be gone for good. */
function assertBodies(item: StoredItem, input: ConvertedItem): void {
  const { htmlContent, yjsState } = input;
  if (htmlContent !== undefined && !isSealedContent(htmlContent)) throw refused('plain text');
  if (item.htmlContent && htmlContent === undefined) throw refused('the saved text is missing');
  if (hasBytes(item.yjsState) && !yjsState) throw refused('the state is missing');
}

/** @throws ITEM_REFUSED, ITEM_TOO_LARGE */
function assertEnvelope(state: Uint8Array): void {
  try {
    assertNewEnvelope(state, {
      entryMaxBytes: env.E2EE_ENTRY_MAX_BYTES,
      documentMaxBytes: env.E2EE_DOCUMENT_MAX_BYTES,
    });
  } catch (error) {
    const tooLarge = error instanceof EnvelopeRefusal && error.reason !== 'plain-content-refused';
    throw new Error(tooLarge ? 'ITEM_TOO_LARGE' : 'ITEM_REFUSED', { cause: error });
  }
}

/** The columns of the bodies, for a page, a version and a template. */
function bodyColumns(item: StoredItem, input: ConvertedItem, keyEpoch: number) {
  return {
    // An empty text holds nothing: it is not sealed
    htmlContent: input.htmlContent ?? item.htmlContent,
    htmlKeyEpoch: keyEpoch,
    yjsState: input.yjsState ? new Uint8Array(input.yjsState) : null,
    yjsFormat: CONTENT_FORMAT_ENVELOPE,
    yjsKeyEpoch: keyEpoch,
  };
}

function pageColumns(item: StoredItem, input: ConvertedItem, keyEpoch: number) {
  const { page } = item;
  if (!page) throw new Error('Invariant broken: a page without its page fields');
  const live = page.syncState === 'SYNCED';
  const waits = input.needsChoice || page.syncState === 'NEEDS_CHOICE';
  if (input.needsChoice && (live || page.type === 'canvas')) throw refused('no choice here');
  if (waits && !(input.htmlContent && input.yjsState)) throw refused('a choice needs two bodies');
  // A live page takes its body from the state: with a text alone it would open empty
  if (input.htmlContent && !input.yjsState) throw refused('a text without a state');
  return {
    ...bodyColumns(item, input, keyEpoch),
    plainContent: null,
    updatedAt: item.updatedAt,
    contentRevision: { increment: 1 },
    syncState: waits ? ('NEEDS_CHOICE' as const) : ('SYNCED' as const),
    // The history of a live page goes on inside the entries, so copies on devices still fit
    yjsLineage: waits ? null : ((live ? page.yjsLineage : null) ?? randomUUID()),
  };
}

function copyColumns(item: StoredItem, input: ConvertedItem, keyEpoch: number) {
  const { copy } = item;
  if (!copy) throw new Error('Invariant broken: a saved copy without its fields');
  const isText = item.htmlContent !== null;
  const payload = isText ? Buffer.from(input.htmlContent ?? '', 'utf8') : input.yjsState;
  if (!payload || payload.byteLength === 0) throw refused('the payload is missing');
  // One envelope of crypto/symmetric.ts, not a document
  if (!isText && !isSealedContent(Buffer.from(payload).toString('base64'))) {
    throw refused('a readable payload');
  }
  const wasSealed = ['HTML_ENVELOPE', 'YJS_CLIENT_ENCRYPTED'].includes(copy.payloadFormat);
  return {
    payload: new Uint8Array(payload),
    payloadFormat: isText ? ('HTML_ENVELOPE' as const) : ('YJS_CLIENT_ENCRYPTED' as const),
    keyEpoch,
    // The hash of a readable payload tells a guesser when the guess is right
    ...(!wasSealed && { contentHash: sha256(payload) }),
  };
}

async function writeItem(
  tx: Prisma.TransactionClient,
  kind: RowKind,
  id: string,
  item: StoredItem,
  input: ConvertedItem,
  keyEpoch: number
): Promise<void> {
  if (input.needsChoice && kind !== 'PAGE') throw refused('only a page waits for a choice');
  const marked = input.savedTextIsBody === true;
  if (marked && (kind === 'PAGE' || kind === 'SAVED_COPY')) throw refused('no mark here');
  if (marked && !(input.htmlContent && input.yjsState)) throw refused('a mark needs two bodies');

  switch (kind) {
    case 'PAGE':
      await tx.page.update({ where: { id }, data: pageColumns(item, input, keyEpoch) });
      return;
    case 'VERSION':
      await tx.pageVersion.update({
        where: { id },
        data: { ...bodyColumns(item, input, keyEpoch), savedTextIsBody: marked },
      });
      return;
    case 'TEMPLATE':
      await tx.template.update({
        where: { id },
        data: {
          ...bodyColumns(item, input, keyEpoch),
          savedTextIsBody: marked,
          updatedAt: item.updatedAt,
        },
      });
      return;
    case 'SAVED_COPY':
      await tx.pageContentBackup.update({
        where: { id },
        data: copyColumns(item, input, keyEpoch),
      });
      return;
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown kind of item ${String(unknown)}`);
    }
  }
}

/** The digest of a stored item, as readItem gives it. */
export function digestOfItem(item: StoredItem, organizationId: string, name: string): string {
  return digestOf(item, openState(item, organizationId, name));
}

/** An item that is converted or deleted is not one that stays unopened. */
export async function forgetUnopened(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kind: UpgradeKind,
  itemId: string
): Promise<void> {
  await tx.unopenedItem.deleteMany({ where: { organizationId, kind, itemId } });
}

/** Store what an open document of the old format still has in memory, so that the digest sees it. */
export async function flushPage(
  organizationId: string,
  pageId: string,
  userId: string
): Promise<void> {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId, syncState: 'SYNCED', yjsFormat: 1 },
    select: { yjsLineage: true },
  });
  if (!page?.yjsLineage) return;
  await flushLoadedDocument({ organizationId, pageId, lineage: page.yjsLineage, userId });
}

/**
 * Store an item that the browser sealed with the present key, in place of the old form.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, KeyEpochError, ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED,
 *   ITEM_CHANGED, ITEM_REFUSED, ITEM_TOO_LARGE, PAGE_FLUSH_FAILED
 */
export async function submitItem(
  organizationId: string,
  userId: string,
  kind: RowKind,
  id: string,
  input: ConvertedItem
): Promise<void> {
  assertUpgradeOn();
  // A saved copy is one envelope. The other kinds hold a document of entries
  if (input.yjsState && kind !== 'SAVED_COPY') assertEnvelope(input.yjsState);
  if (kind === 'PAGE') await flushPage(organizationId, id, userId);

  await prisma.$transaction(async (tx) => {
    // Order of the locks: organisation, then the item
    const keyEpoch = await lockRunningUpgrade(tx, organizationId, userId);
    if ((input.keyEpoch ?? FIRST_KEY_EPOCH) !== keyEpoch) throw new KeyEpochError(keyEpoch);
    const item = await lockUnconverted(tx, organizationId, kind, id);
    if (digestOfItem(item, organizationId, `${kind} ${id}`) !== input.digest)
      throw new Error('ITEM_CHANGED');
    assertBodies(item, input);
    await writeItem(tx, kind, id, item, input, keyEpoch);
    await forgetUnopened(tx, organizationId, kind, id);
    // The rule has the last word: what it still lists was not converted
    const [left] = await listUnconverted(organizationId, kind, { limit: 1, id }, tx);
    if (left) throw new Error(`Invariant broken: ${kind} ${id} is not converted after its submit`);
  });
}
