import type { FastifyReply } from 'fastify';
import { prisma } from '../lib/prisma.js';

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
