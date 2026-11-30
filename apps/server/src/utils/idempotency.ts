/**
 * Idempotency-Key handling for create-type requests whose work cannot sit in
 * one database transaction (for example: upload files, then create rows).
 *
 * The UNIQUE (organizationId, scope, key) index is the lock. The caller:
 *   1. `claimIdempotencyKey` — returns `run`, or a response to replay or refuse.
 *   2. does the work, then commits its rows together with `markIdempotencySucceeded`
 *      inside one transaction, so a stored result always matches real rows.
 *   3. on any error calls `releaseIdempotencyKey`, so the client may retry.
 */
import { createHash } from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { Prisma } from '../generated/prisma/client.js';

/** An in-progress claim older than this is treated as a crashed request. */
export const IDEMPOTENCY_STALE_MS = 10 * 60 * 1000;

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidIdempotencyKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

/** The 400 body for a malformed Idempotency-Key header. */
export const INVALID_IDEMPOTENCY_KEY_BODY = {
  success: false,
  error: {
    code: 'INVALID_IDEMPOTENCY_KEY',
    message: 'Idempotency-Key must be 8 to 128 letters, digits, - or _',
  },
} as const;

/**
 * The optional Idempotency-Key header: undefined when absent, null when
 * malformed (the caller answers 400 with INVALID_IDEMPOTENCY_KEY_BODY).
 */
export function readIdempotencyKey(
  headers: Record<string, string | string[] | undefined>
): string | undefined | null {
  const key = headers['idempotency-key'];
  if (key === undefined) return undefined;
  return isValidIdempotencyKey(key) ? key : null;
}

export function hashRequest(...parts: (string | Uint8Array)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export interface IdempotencyTarget {
  organizationId: string;
  scope: string;
  key: string;
}

export type ClaimResult =
  | { outcome: 'run' }
  | { outcome: 'replay'; status: number; body: unknown }
  | { outcome: 'in_progress' }
  | { outcome: 'mismatch' };

function where(t: IdempotencyTarget) {
  return {
    organizationId_scope_key: { organizationId: t.organizationId, scope: t.scope, key: t.key },
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function claimIdempotencyKey(
  target: IdempotencyTarget,
  requestHash: string,
  now: Date = new Date()
): Promise<ClaimResult> {
  try {
    await prisma.idempotencyKey.create({ data: { ...target, requestHash, lockedAt: now } });
    return { outcome: 'run' };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }

  const existing = await prisma.idempotencyKey.findUnique({ where: where(target) });
  if (!existing) {
    // Deleted between the insert and the read (org removed): a broken assumption.
    throw new Error(`Idempotency key ${target.scope}/${target.key} vanished during claim`);
  }
  if (existing.requestHash !== requestHash) return { outcome: 'mismatch' };
  if (existing.status === 'succeeded') {
    if (existing.responseStatus === null) {
      throw new Error(`Idempotency key ${target.key} succeeded without a stored response`);
    }
    return { outcome: 'replay', status: existing.responseStatus, body: existing.responseBody };
  }

  // Failed, or in progress but stale: take it over atomically. Only one racer wins.
  const staleBefore = new Date(now.getTime() - IDEMPOTENCY_STALE_MS);
  const taken = await prisma.idempotencyKey.updateMany({
    where: {
      ...target,
      requestHash,
      OR: [{ status: 'failed' }, { status: 'in_progress', lockedAt: { lt: staleBefore } }],
    },
    data: { status: 'in_progress', lockedAt: now },
  });
  return taken.count === 1 ? { outcome: 'run' } : { outcome: 'in_progress' };
}

/** Store the response. Call it inside the transaction that writes the rows. */
export async function markIdempotencySucceeded(
  tx: Prisma.TransactionClient,
  target: IdempotencyTarget,
  status: number,
  body: unknown
): Promise<void> {
  await tx.idempotencyKey.update({
    where: where(target),
    data: {
      status: 'succeeded',
      responseStatus: status,
      responseBody: body as Prisma.InputJsonValue,
    },
  });
}

/** Mark a claim failed so the same key can run again. */
export async function releaseIdempotencyKey(target: IdempotencyTarget): Promise<void> {
  await prisma.idempotencyKey.updateMany({
    where: { ...target, status: 'in_progress' },
    data: { status: 'failed' },
  });
}
