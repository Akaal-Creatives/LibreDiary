import type { FastifyReply } from 'fastify';
import { CONTENT_FORMAT_ENVELOPE } from '@librediary/shared/utils';
import { prisma } from '../lib/prisma.js';
import type { Prisma } from '../generated/prisma/client.js';

/** What a client means that sends no number: it was made before a workspace could get a new key. */
export const FIRST_KEY_EPOCH = 1;

/** On a download: the number of the key that sealed the file. Absent means the first key. */
export const KEY_EPOCH_HEADER = 'X-Key-Epoch';

/** Content was sealed with another key than the present one of the workspace. */
export class KeyEpochError extends Error {
  /** @param keyEpoch the number of the present key */
  constructor(readonly keyEpoch: number) {
    super('KEY_EPOCH_OUTDATED');
  }
}

/** The client can seal the content again with the present key, and send it again. */
export function sendKeyEpochError(reply: FastifyReply, error: KeyEpochError): FastifyReply {
  return reply.status(409).send({
    success: false,
    error: {
      code: error.message,
      message: 'Nothing was saved. The workspace has another key now.',
      details: { keyEpoch: error.keyEpoch },
    },
  });
}

/**
 * The number to store with content that a browser sealed. The server cannot see which key was
 * used: the client says it. A save that was checked just before the key changed is stored with
 * its own, older number, so it is found and sealed again. A workspace that is not encrypted
 * has nothing to check.
 * @throws KeyEpochError
 */
export async function checkKeyEpoch(
  organizationId: string,
  named: number | undefined
): Promise<number> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { isEncrypted: true, keyEpoch: true },
  });
  if (!org) throw new Error(`Organisation ${organizationId} does not exist`);
  if (org.isEncrypted && (named ?? FIRST_KEY_EPOCH) !== org.keyEpoch) {
    throw new KeyEpochError(org.keyEpoch);
  }
  return org.keyEpoch;
}

export interface HeldWorkspace {
  isEncrypted: boolean;
  keyEpoch: number;
  /** The live pages are envelope documents (content format 2). */
  envelope: boolean;
  /** An upgrade to content format 2 runs: what has an older key is found and sealed again. */
  upgrading: boolean;
}

/**
 * Hold the key and the format of a workspace until the transaction ends. A write of content
 * checks them and stores in one transaction: a write that was checked before an upgrade and
 * stored after its finish would leave content that nobody converts any more. Other writes of
 * content go on side by side. Take it before the lock of a page.
 */
export async function holdWorkspace(
  tx: Prisma.TransactionClient,
  organizationId: string
): Promise<HeldWorkspace> {
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR SHARE`;
  // A statement of its own: it sees what the one before it waited for
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: {
      isEncrypted: true,
      keyEpoch: true,
      contentFormat: true,
      contentUpgradeStartedAt: true,
      contentUpgradedAt: true,
    },
  });
  if (!org) throw new Error(`Organisation ${organizationId} does not exist`);
  return {
    isEncrypted: org.isEncrypted,
    keyEpoch: org.keyEpoch,
    envelope: org.contentFormat === CONTENT_FORMAT_ENVELOPE,
    upgrading: !!org.contentUpgradeStartedAt && !org.contentUpgradedAt,
  };
}

/**
 * Hold the workspace for content that checkKeyEpoch passed with this number.
 * @throws KeyEpochError when the workspace got another key since then
 */
export async function holdKey(
  tx: Prisma.TransactionClient,
  organizationId: string,
  keyEpoch: number
): Promise<void> {
  const org = await holdWorkspace(tx, organizationId);
  if (org.isEncrypted && org.keyEpoch !== keyEpoch) throw new KeyEpochError(org.keyEpoch);
}
