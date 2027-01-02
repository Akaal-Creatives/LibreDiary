/**
 * The end of the upgrade to content format 2: the items that do not convert, and the finish.
 *
 * An item that the server could still read (exposed) blocks the finish until it is converted or
 * an admin deletes the copy that fails. An item that a browser sealed and that no key opens may
 * stay: an admin confirms it, as it is at that moment.
 */
import { createHash } from 'node:crypto';
import { CONTENT_FORMAT_ENVELOPE, KEY_SHARE_VERSION } from '@librediary/shared/utils';
import { prisma } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { FIRST_KEY_EPOCH, KeyEpochError } from '../../utils/key-epoch.js';
import { logAudit } from '../audit/audit.service.js';
import { objectsOf } from '../files/file-content.js';
import { getStorageProvider } from '../files/storage/index.js';
import {
  digestOfItem,
  flushPage,
  forgetUnopened,
  lockRunningUpgrade,
  lockUnconverted,
  type RowKind,
} from './upgrade-convert.service.js';
import { clearReplacedFiles, findUnconverted, openFile } from './upgrade-files.service.js';
import { listUnconverted, UPGRADE_KINDS, type UpgradeKind } from './upgrade-items.js';
import { assertUpgradeOn } from './upgrade.service.js';

/** Why a sealed item stays. An item that is only too large converts after a limit is raised. */
export const UNOPENED_REASONS = ['DOES_NOT_OPEN', 'NOT_READABLE'] as const;
export type UnopenedReason = (typeof UNOPENED_REASONS)[number];

/** The saved text or the Yjs state of an item that can have both. */
export const ITEM_PARTS = ['text', 'state'] as const;
export type ItemPart = (typeof ITEM_PARTS)[number];

interface ItemRef {
  organizationId: string;
  userId: string;
  kind: UpgradeKind;
  id: string;
}

/** The finish was refused: this item is the first one that is left. Nothing was changed. */
export class UpgradeItemsLeftError extends Error {
  constructor(
    readonly kind: UpgradeKind,
    readonly itemId: string,
    /** The server could read it, so a confirmation is not enough. */
    readonly exposed: boolean
  ) {
    super('UPGRADE_ITEMS_LEFT');
  }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const refused = (why: string) => new Error('ITEM_REFUSED', { cause: why });

/**
 * Confirm that a sealed item which does not open stays as it is.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED, ITEM_CHANGED,
 *   ITEM_EXPOSED, ITEM_CONTENT_MISSING, STORAGE_FAILED
 */
export async function confirmUnopened(
  { organizationId, userId, kind, id }: ItemRef,
  { digest, reason }: { digest: string; reason: UnopenedReason }
): Promise<void> {
  assertUpgradeOn();
  // The bytes of a file are not in the database. An object never changes, so they are read before
  const fileDigest =
    kind === 'FILE' ? sha256((await openFile(organizationId, id)).bytes) : undefined;

  await prisma.$transaction(async (tx) => {
    await lockRunningUpgrade(tx, organizationId);
    const stored =
      kind === 'FILE'
        ? fileDigest
        : digestOfItem(
            await lockUnconverted(tx, organizationId, kind, id),
            organizationId,
            `${kind} ${id}`
          );
    const [item] = await listUnconverted(organizationId, kind, { limit: 1, id }, tx);
    if (!item) throw new Error('ITEM_ALREADY_CONVERTED');
    if (stored !== digest) throw new Error('ITEM_CHANGED');
    if (item.exposed) throw new Error('ITEM_EXPOSED');
    const confirmed = { contentDigest: digest, reason, confirmedById: userId };
    await tx.unopenedItem.upsert({
      where: { organizationId_kind_itemId: { organizationId, kind, itemId: id } },
      create: { organizationId, kind, itemId: id, ...confirmed },
      update: confirmed,
    });
  });
}

/** Take one body away. What is left converts like any other item. */
async function deletePart(
  tx: Prisma.TransactionClient,
  kind: Exclude<RowKind, 'SAVED_COPY'>,
  id: string,
  part: ItemPart,
  /** The item has the other body also. */
  otherLeft: boolean
): Promise<void> {
  const cleared = part === 'text' ? { htmlContent: null } : { yjsState: null };
  switch (kind) {
    case 'PAGE': {
      const page = await tx.page.findUniqueOrThrow({ where: { id } });
      // With its state a page loses its live history: a device that still has the old one must
      // not merge it into the new one. The page waits like one that was never live
      const live = part === 'text' && otherLeft && page.syncState === 'SYNCED';
      await tx.page.update({
        where: { id },
        data: {
          ...cleared,
          ...(part === 'text' && { plainContent: null }),
          ...(!live && { syncState: 'LEGACY', yjsLineage: null }),
          contentRevision: { increment: 1 },
        },
      });
      return;
    }
    // A version or a template with no body would open as an empty page
    case 'VERSION':
      if (otherLeft) await tx.pageVersion.update({ where: { id }, data: cleared });
      else await tx.pageVersion.delete({ where: { id } });
      return;
    case 'TEMPLATE':
      if (otherLeft) await tx.template.update({ where: { id }, data: cleared });
      else await tx.template.delete({ where: { id } });
      return;
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown kind of item ${String(unknown)}`);
    }
  }
}

async function deleteFileItem(
  tx: Prisma.TransactionClient,
  organizationId: string,
  id: string
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "File" WHERE "id" = ${id} FOR UPDATE`;
  await findUnconverted(tx, organizationId, id);
  const file = await tx.file.delete({ where: { id } });
  try {
    for (const object of objectsOf(file)) await getStorageProvider().delete(object);
  } catch (error) {
    throw new Error('STORAGE_FAILED', { cause: error });
  }
}

/** The digest of a file, or null when the storage does not have its bytes. */
async function digestOfFile(organizationId: string, id: string): Promise<string | null> {
  try {
    return sha256((await openFile(organizationId, id)).bytes);
  } catch (error) {
    if (error instanceof Error && error.message === 'ITEM_CONTENT_MISSING') return null;
    throw error;
  }
}

/**
 * Delete a copy that does not convert, on the word of an admin. A page itself is never deleted:
 * it loses the named body only.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, ITEM_NOT_FOUND, ITEM_ALREADY_CONVERTED, ITEM_CHANGED,
 *   ITEM_REFUSED, PAGE_FLUSH_FAILED, STORAGE_FAILED
 */
export async function deleteItem(
  { organizationId, userId, kind, id }: ItemRef,
  /** digest: null only for a file with no bytes. part: for the kinds that can have two bodies. */
  { digest, part }: { digest: string | null; part?: ItemPart }
): Promise<void> {
  assertUpgradeOn();
  const hasParts = kind !== 'FILE' && kind !== 'SAVED_COPY';
  if (hasParts !== (part !== undefined)) throw refused('the part to delete');
  if (kind === 'PAGE') await flushPage(organizationId, id, userId);
  const fileDigest = kind === 'FILE' ? await digestOfFile(organizationId, id) : undefined;

  await prisma.$transaction(async (tx) => {
    await lockRunningUpgrade(tx, organizationId);
    if (kind === 'FILE') {
      if (fileDigest !== digest) throw new Error('ITEM_CHANGED');
      await deleteFileItem(tx, organizationId, id);
    } else {
      const item = await lockUnconverted(tx, organizationId, kind, id);
      if (digestOfItem(item, organizationId, `${kind} ${id}`) !== digest) {
        throw new Error('ITEM_CHANGED');
      }
      if (kind === 'SAVED_COPY') {
        await tx.pageContentBackup.delete({ where: { id } });
      } else {
        const has = { text: !!item.htmlContent, state: !!item.yjsState?.byteLength };
        if (!part || !has[part]) throw refused('no such part');
        await deletePart(tx, kind, id, part, part === 'text' ? has.state : has.text);
      }
    }
    await forgetUnopened(tx, organizationId, kind, id);
  });
  logAudit({
    action: 'E2EE_UPGRADE_ITEM_DELETED',
    userId,
    organizationId,
    resourceType: kind,
    resourceId: id,
    ...(part && { metadata: { part } }),
  });
}

const PAGE_OF_ITEMS = 200;

/** @throws UpgradeItemsLeftError */
async function assertNothingLeft(
  tx: Prisma.TransactionClient,
  organizationId: string
): Promise<void> {
  const rows = await tx.unopenedItem.findMany({ where: { organizationId } });
  const confirmed = new Map(rows.map((row) => [`${row.kind} ${row.itemId}`, row.contentDigest]));
  for (const kind of UPGRADE_KINDS) {
    let afterId: string | undefined;
    for (;;) {
      const items = await listUnconverted(
        organizationId,
        kind,
        { limit: PAGE_OF_ITEMS, afterId },
        tx
      );
      for (const { id, exposed } of items) {
        const name = `${kind} ${id}`;
        const digest = confirmed.get(name);
        if (exposed || !digest) throw new UpgradeItemsLeftError(kind, id, exposed);
        // The object of a file never changes: a file that changed is converted
        if (kind === 'FILE') continue;
        const item = await lockUnconverted(tx, organizationId, kind, id);
        if (digestOfItem(item, organizationId, name) !== digest) {
          throw new UpgradeItemsLeftError(kind, id, exposed);
        }
      }
      if (items.length < PAGE_OF_ITEMS) break;
      afterId = items.at(-1)?.id;
    }
  }
}

export interface FinishInput {
  organizationId: string;
  userId: string;
  keyEpoch?: number;
  /**
   * SHA-256 of the locked old key, in hex. The browser sends it after it opened the locked key and
   * compared it with the old key: the server cannot, and the old shares go now.
   */
  lockedOldKeyDigest: string;
}

/**
 * Finish the upgrade: nothing is left that the server could read, and the shares of the old key go.
 * @throws UPGRADE_OFF, UPGRADE_NOT_RUNNING, KeyEpochError, UpgradeItemsLeftError,
 *   OLD_KEY_NOT_CHECKED, 'You do not hold the key of this workspace', STORAGE_FAILED
 */
export async function finishUpgrade(input: FinishInput): Promise<void> {
  assertUpgradeOn();
  const { organizationId, userId, lockedOldKeyDigest } = input;
  await clearReplacedFiles(organizationId);

  await prisma.$transaction(
    async (tx) => {
      // Waits for each submit that runs, and holds new ones back
      await tx.$queryRaw`
        SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR NO KEY UPDATE`;
      const keyEpoch = await lockRunningUpgrade(tx, organizationId);
      if ((input.keyEpoch ?? FIRST_KEY_EPOCH) !== keyEpoch) throw new KeyEpochError(keyEpoch);

      const { lockedOldKey } = await tx.organization.findUniqueOrThrow({
        where: { id: organizationId },
      });
      if (!lockedOldKey) throw new Error('Invariant broken: an upgrade without its old key');
      if (sha256(Buffer.from(lockedOldKey, 'base64')) !== lockedOldKeyDigest) {
        throw new Error('OLD_KEY_NOT_CHECKED');
      }

      const shares = await tx.workspaceKeyShare.findMany({ where: { organizationId } });
      if (!shares.some((share) => share.userId === userId)) {
        throw new Error('You do not hold the key of this workspace');
      }
      // Each was made for the hybrid key of its member, which never changes (newShareColumns)
      if (shares.some((s) => s.keyEpoch !== keyEpoch || s.version !== KEY_SHARE_VERSION.HYBRID)) {
        throw new Error('Invariant broken: a present share of another key or version');
      }
      await assertNothingLeft(tx, organizationId);

      // A page with no state counts as converted. A document of the old format that is still open
      // must not store into it from now on
      await tx.page.updateMany({
        where: { organizationId, yjsFormat: { not: CONTENT_FORMAT_ENVELOPE }, yjsState: null },
        data: { yjsFormat: CONTENT_FORMAT_ENVELOPE, yjsKeyEpoch: keyEpoch },
      });
      await tx.retiredKeyShare.deleteMany({
        where: { organizationId, keyEpoch: { lt: keyEpoch } },
      });
      await tx.organization.update({
        where: { id: organizationId },
        data: { contentUpgradedAt: new Date() },
      });
    },
    // The count goes through each table of the workspace
    { timeout: 60_000 }
  );
  logAudit({ action: 'E2EE_UPGRADE_FINISHED', userId, organizationId });
}
