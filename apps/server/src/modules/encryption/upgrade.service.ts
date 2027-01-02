/**
 * The upgrade of an encrypted workspace to content format 2. The browser of an owner or admin
 * does the work, because only a browser has the keys. This module keeps the state of it.
 *
 * The workspace gets a new key and format 2 at the START, in one step: loads and stores go by
 * the format of the workspace, and nothing new may be sealed with the old key. The items follow
 * one by one (upgrade-items.ts tells which are left).
 */
import {
  CONTENT_FORMAT_ENVELOPE,
  CONTENT_FORMAT_READABLE,
  KEY_SHARE_VERSION,
} from '@librediary/shared/utils';
import { env } from '../../config/index.js';
import { prisma } from '../../lib/prisma.js';
import type { Prisma, UnopenedItem, WorkspaceKeyShare } from '../../generated/prisma/client.js';
import { FIRST_KEY_EPOCH, KeyEpochError } from '../../utils/key-epoch.js';
import { logAudit } from '../audit/audit.service.js';
import { requestAccessRecheck } from '../collaboration/live-notifier.js';
import { newShareColumns, type HybridShareFields } from './key-share.js';
import { countUnconverted, type UnconvertedCounts } from './upgrade-items.js';

export type UpgradeStatus = 'not-started' | 'running' | 'finished';

/** A member who holds a share of the present key. */
export interface KeyHolder {
  userId: string;
  name: string | null;
  email: string;
  /** Null: this member has to unlock one time in a current client, and then needs a new grant. */
  pqPublicKey: string | null;
}

export interface UpgradeState {
  status: UpgradeStatus;
  startedAt: string | null;
  finishedAt: string | null;
  keyEpoch: number;
  /** Before the start: for whom the browser has to make a share of the new key. */
  holders: KeyHolder[];
  /** During the upgrade: what is left. The unopened items count as sealed ones. */
  remaining: UnconvertedCounts | null;
  /** The sealed items that an admin confirmed: no key opened them, and they stay. */
  unopened: Pick<UnopenedItem, 'kind' | 'itemId' | 'reason' | 'createdAt'>[];
  lockedOldKey: string | null;
}

export interface StartUpgradeInput {
  organizationId: string;
  userId: string;
  /** The number of the key that the browser holds: the one to replace. */
  keyEpoch?: number;
  /** Shares of the new key. One is for the caller. */
  shares: ({ userId: string } & HybridShareFields)[];
  /** The holders without a hybrid key. The admin saw and accepted that they wait. */
  waiting: string[];
  lockedOldKey: string;
}

/** The members are not as the browser saw them: nothing was changed. */
export class UpgradeMembersError extends Error {
  constructor(
    /** Holders with a hybrid key. Each needs a share. */
    readonly needShare: string[],
    /** Holders without one. The admin has to accept each. */
    readonly mustWait: string[]
  ) {
    super('UPGRADE_MEMBERS_CHANGED');
  }
}

/** @throws UPGRADE_OFF. Every route calls it first, so that a switched-off server reads nothing. */
export function assertUpgradeOn(): void {
  if (!env.E2EE_UPGRADE_ENABLED) throw new Error('UPGRADE_OFF');
}

function statusOf(org: {
  contentUpgradeStartedAt: Date | null;
  contentUpgradedAt: Date | null;
}): UpgradeStatus {
  if (!org.contentUpgradeStartedAt) return 'not-started';
  return org.contentUpgradedAt ? 'finished' : 'running';
}

/** The present members who hold a share, in the order of their ids. */
async function listHolders(
  organizationId: string,
  db: Prisma.TransactionClient = prisma
): Promise<KeyHolder[]> {
  // By membership: the share of a person who left stays in the table
  return db.$queryRaw<KeyHolder[]>`
    SELECT u."id" AS "userId", u."name", u."email", e."pqPublicKey"
    FROM "WorkspaceKeyShare" s
    JOIN "OrganizationMember" m
      ON m."organizationId" = s."organizationId" AND m."userId" = s."userId"
    JOIN "User" u ON u."id" = s."userId"
    LEFT JOIN "UserEncryption" e ON e."userId" = s."userId"
    WHERE s."organizationId" = ${organizationId}
    ORDER BY u."id"`;
}

/** @throws UPGRADE_OFF, 'Organisation not found', 'Workspace is not encrypted' */
export async function getUpgradeState(organizationId: string): Promise<UpgradeState> {
  assertUpgradeOn();
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) throw new Error('Organisation not found');
  if (!org.isEncrypted) throw new Error('Workspace is not encrypted');
  const status = statusOf(org);
  return {
    status,
    startedAt: org.contentUpgradeStartedAt?.toISOString() ?? null,
    finishedAt: org.contentUpgradedAt?.toISOString() ?? null,
    keyEpoch: org.keyEpoch,
    holders: status === 'not-started' ? await listHolders(organizationId) : [],
    remaining: status === 'running' ? await countUnconverted(organizationId) : null,
    unopened: await prisma.unopenedItem.findMany({
      where: { organizationId },
      select: { kind: true, itemId: true, reason: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    lockedOldKey: org.lockedOldKey,
  };
}

const sameSet = (a: string[], b: string[]) =>
  new Set(a).size === a.length && a.length === b.length && a.every((id) => b.includes(id));

/**
 * Nobody may lose access without the admin knowing, and nobody may get it here who had none.
 * @throws UpgradeMembersError
 */
function assertEveryHolderNamed(holders: KeyHolder[], input: StartUpgradeInput): void {
  const needShare = holders.filter((h) => h.pqPublicKey !== null).map((h) => h.userId);
  const mustWait = holders.filter((h) => h.pqPublicKey === null).map((h) => h.userId);
  const shared = input.shares.map((share) => share.userId);
  if (!sameSet(shared, needShare) || !sameSet(input.waiting, mustWait)) {
    throw new UpgradeMembersError(needShare, mustWait);
  }
}

/** Give the workspace its new number and format, once. The row stays locked until the commit. */
async function takeNextKey(
  tx: Prisma.TransactionClient,
  { organizationId, keyEpoch, lockedOldKey }: StartUpgradeInput
): Promise<number> {
  const present = keyEpoch ?? FIRST_KEY_EPOCH;
  const [org] = await tx.organization.updateManyAndReturn({
    // By the old values: of two admins who start at the same time, one finds no row
    where: {
      id: organizationId,
      isEncrypted: true,
      contentFormat: CONTENT_FORMAT_READABLE,
      contentUpgradeStartedAt: null,
      keyEpoch: present,
    },
    data: {
      keyEpoch: { increment: 1 },
      contentFormat: CONTENT_FORMAT_ENVELOPE,
      contentUpgradeStartedAt: new Date(),
      contentUpgradedAt: null,
      lockedOldKey,
    },
  });
  if (org) return org.keyEpoch;

  const now = await tx.organization.findUnique({ where: { id: organizationId } });
  if (!now) throw new Error('Organisation not found');
  if (!now.isEncrypted) throw new Error('Workspace is not encrypted');
  if (now.contentUpgradeStartedAt || now.contentFormat !== CONTENT_FORMAT_READABLE) {
    throw new Error('UPGRADE_ALREADY_STARTED');
  }
  throw new KeyEpochError(now.keyEpoch);
}

/**
 * The old shares of the members stay, apart, until the finish: items of the old key still need
 * them. The share of a person who left goes now.
 */
async function retireShares(
  tx: Prisma.TransactionClient,
  organizationId: string,
  holders: KeyHolder[]
): Promise<void> {
  // FOR UPDATE: a member may be replacing their own share at this moment
  const shares = await tx.$queryRaw<WorkspaceKeyShare[]>`
    SELECT * FROM "WorkspaceKeyShare" WHERE "organizationId" = ${organizationId}
    ORDER BY "userId" FOR UPDATE`;
  await tx.retiredKeyShare.createMany({
    data: shares
      .filter((share) => holders.some((holder) => holder.userId === share.userId))
      .map(({ id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...share }) => share),
  });
  await tx.workspaceKeyShare.deleteMany({ where: { organizationId } });
}

/**
 * Start the upgrade: a new key, format 2, and a share of the new key for each member who can
 * have one. All or nothing.
 * @throws UPGRADE_OFF, UPGRADE_ALREADY_STARTED, KeyEpochError, UpgradeMembersError,
 *   'You do not hold the key of this workspace', 'The key share is not for the stored key'
 */
export async function startUpgrade(input: StartUpgradeInput): Promise<{ keyEpoch: number }> {
  assertUpgradeOn();
  const { organizationId, userId } = input;
  const keyEpoch = await prisma.$transaction(async (tx) => {
    // Order of the locks: organisation, membership, share
    const next = await takeNextKey(tx, input);
    // A member who leaves now waits, and then has the new share deleted or kept like any other
    await tx.$queryRaw`
      SELECT "id" FROM "OrganizationMember" WHERE "organizationId" = ${organizationId}
      ORDER BY "userId" FOR KEY SHARE`;

    const holders = await listHolders(organizationId, tx);
    if (!holders.some((holder) => holder.userId === userId)) {
      throw new Error('You do not hold the key of this workspace');
    }
    assertEveryHolderNamed(holders, input);
    await retireShares(tx, organizationId, holders);

    const keys = new Map(holders.map((holder) => [holder.userId, holder.pqPublicKey]));
    await tx.workspaceKeyShare.createMany({
      data: input.shares.map(({ userId: memberId, ...share }) => ({
        organizationId,
        userId: memberId,
        keyEpoch: next,
        ...newShareColumns(
          { version: KEY_SHARE_VERSION.HYBRID, ...share },
          keys.get(memberId) ?? null
        ),
      })),
    });
    return next;
  });

  // Close the live pages: their browsers must load them again under the new key. What the server
  // has in memory is still stored (storeDocument)
  requestAccessRecheck(null);
  logAudit({ action: 'E2EE_UPGRADE_STARTED', userId, organizationId });
  return { keyEpoch };
}
