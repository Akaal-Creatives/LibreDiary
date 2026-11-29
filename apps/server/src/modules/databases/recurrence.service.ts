import { prisma } from '../../lib/prisma.js';
import type { DatabaseRow, RecurrenceStatus, Prisma } from '../../generated/prisma/client.js';
import { logAudit } from '../audit/audit.service.js';
import { createNotification } from '../notifications/notifications.service.js';
import { shouldSendEmail } from '../notifications/notifications.prefs.service.js';
import { logger } from '../../lib/logger.js';
import { findRowInOrg } from './row-lookup.js';
import {
  computeNextOccurrence,
  formatRecurrenceRule,
  parseRecurrenceRule,
} from '@librediary/shared/utils';

// ===========================================
// TYPES
// ===========================================

export interface SetRecurrenceInput {
  recurrenceRule: string;
}

// ===========================================
// COMPLETION TRIGGER
// ===========================================

/**
 * "Create next occurrence on completion" settings, read from the config of a
 * RECURRENCE property: { completionPropertyId, completionValue? }.
 * When set, the database repeats rows on completion, not on a timer.
 */
export interface CompletionTrigger {
  propertyId: string;
  kind: 'CHECKBOX' | 'SELECT';
  /** true for a CHECKBOX; the option label for a SELECT. */
  doneValue: true | string;
}

function readCompletionConfig(config: unknown): { propertyId: string; value: unknown } | null {
  if (!config || typeof config !== 'object') return null;
  const c = config as Record<string, unknown>;
  if (typeof c.completionPropertyId !== 'string' || !c.completionPropertyId) return null;
  return { propertyId: c.completionPropertyId, value: c.completionValue };
}

/**
 * Check completion settings before they are saved on a RECURRENCE property.
 * The target must be a CHECKBOX, or a SELECT with an existing done option.
 */
export async function validateCompletionConfig(databaseId: string, config: unknown) {
  const completion = readCompletionConfig(config);
  if (!completion) return;

  const target = await prisma.databaseProperty.findFirst({
    where: { id: completion.propertyId, databaseId },
  });
  if (!target) throw new Error('INVALID_PROPERTY_CONFIG');

  if (target.type === 'CHECKBOX') return;
  if (target.type === 'SELECT') {
    const options = ((target.config as Record<string, unknown> | null)?.options ?? []) as Array<{
      label?: unknown;
    }>;
    const ok =
      typeof completion.value === 'string' && options.some((o) => o.label === completion.value);
    if (ok) return;
  }
  throw new Error('INVALID_PROPERTY_CONFIG');
}

/** The completion trigger of a database, or null for timer-based recurrence. */
export async function getCompletionTrigger(databaseId: string): Promise<CompletionTrigger | null> {
  const recurrenceProps = await prisma.databaseProperty.findMany({
    where: { databaseId, type: 'RECURRENCE' },
    orderBy: { position: 'asc' },
  });

  for (const prop of recurrenceProps) {
    const completion = readCompletionConfig(prop.config);
    if (!completion) continue;

    const target = await prisma.databaseProperty.findFirst({
      where: { id: completion.propertyId, databaseId },
    });
    if (target?.type === 'CHECKBOX') {
      return { propertyId: target.id, kind: 'CHECKBOX', doneValue: true };
    }
    if (target?.type === 'SELECT' && typeof completion.value === 'string' && completion.value) {
      return { propertyId: target.id, kind: 'SELECT', doneValue: completion.value };
    }
    // The target was deleted or changed type after the config was saved
    logger.warn(
      { databaseId, propertyId: prop.id, completionPropertyId: completion.propertyId },
      'Recurrence completion property is missing or has the wrong type; completion is off'
    );
    return null;
  }
  return null;
}

// ===========================================
// SERVICE FUNCTIONS
// ===========================================

export async function setRecurrenceRule(
  orgId: string,
  databaseId: string,
  rowId: string,
  input: SetRecurrenceInput,
  userId: string
) {
  await findRowInOrg(orgId, databaseId, rowId);

  // Validate the rule, and check that it can match from today
  let recurrenceRule: string;
  let nextOccurrenceAt: Date | null;
  try {
    recurrenceRule = formatRecurrenceRule(parseRecurrenceRule(input.recurrenceRule));
    nextOccurrenceAt = computeNextOccurrence(recurrenceRule, new Date());
  } catch {
    throw new Error('INVALID_RECURRENCE_RULE');
  }

  // A database that repeats on completion has no timer: the scheduler skips null
  if (await getCompletionTrigger(databaseId)) nextOccurrenceAt = null;

  const updated = await prisma.databaseRow.update({
    where: { id: rowId },
    data: {
      recurrenceRule,
      recurrenceStatus: 'ACTIVE',
      nextOccurrenceAt,
    },
  });

  logAudit({
    action: 'DATABASE_ROW_RECURRENCE_SET',
    userId,
    organizationId: orgId,
    resourceType: 'database_row',
    resourceId: rowId,
    metadata: { databaseId, recurrenceRule },
  });

  return updated;
}

export async function setRecurrenceStatus(
  orgId: string,
  databaseId: string,
  rowId: string,
  status: RecurrenceStatus,
  _userId: string
) {
  const row = await findRowInOrg(orgId, databaseId, rowId);

  if (!row.recurrenceRule) throw new Error('ROW_NOT_RECURRING');

  return prisma.databaseRow.update({
    where: { id: rowId },
    data: { recurrenceStatus: status },
  });
}

export async function skipOccurrence(
  orgId: string,
  databaseId: string,
  rowId: string,
  _userId: string
) {
  const row = await findRowInOrg(orgId, databaseId, rowId);

  if (!row.recurrenceRule || row.recurrenceStatus !== 'ACTIVE') {
    throw new Error('ROW_NOT_RECURRING');
  }

  if (await getCompletionTrigger(databaseId)) throw new Error('RECURRENCE_ON_COMPLETION');

  const base = row.nextOccurrenceAt ?? new Date();
  const nextOccurrenceAt = computeNextOccurrence(row.recurrenceRule, base);

  return prisma.databaseRow.update({
    where: { id: rowId },
    data: { nextOccurrenceAt },
  });
}

async function nextPosition(tx: Prisma.TransactionClient, databaseId: string): Promise<number> {
  const maxPos = await tx.databaseRow.aggregate({
    where: { databaseId },
    _max: { position: true },
  });
  return (maxPos._max.position ?? -1) + 1;
}

/**
 * Timer-based recurrence: copy the template row when it is due.
 * Called by the scheduler, not by a user.
 *
 * The template row carries the series. The copy is a plain row (no rule,
 * no status), so the scheduler never picks the copy up as a second template.
 * The template is claimed with a conditional update, so two scheduler runs
 * that see the same due row create one copy, not two.
 *
 * Returns the new row, or null if nothing was created.
 */
export async function createNextOccurrence(rowId: string): Promise<DatabaseRow | null> {
  const row = await prisma.databaseRow.findUnique({ where: { id: rowId } });
  if (!row || !row.recurrenceRule || row.recurrenceStatus !== 'ACTIVE' || !row.nextOccurrenceAt) {
    return null;
  }
  const dueAt = row.nextOccurrenceAt;

  if (await getCompletionTrigger(row.databaseId)) {
    // The database was switched to "repeat on completion": stop the timer
    await prisma.databaseRow.updateMany({
      where: { id: row.id, nextOccurrenceAt: dueAt },
      data: { nextOccurrenceAt: null },
    });
    return null;
  }

  const nextOccurrenceAt = computeNextOccurrence(row.recurrenceRule, dueAt);

  const created = await prisma.$transaction(async (tx) => {
    const claim = await tx.databaseRow.updateMany({
      where: { id: row.id, recurrenceStatus: 'ACTIVE', nextOccurrenceAt: dueAt },
      data: { nextOccurrenceAt },
    });
    if (claim.count !== 1) return null;

    return tx.databaseRow.create({
      data: {
        databaseId: row.databaseId,
        createdById: row.createdById,
        position: await nextPosition(tx, row.databaseId),
        cells: row.cells as Prisma.InputJsonValue,
        recurrenceParentId: row.recurrenceParentId ?? row.id,
      },
    });
  });
  if (!created) return null;

  logAudit({
    action: 'DATABASE_ROW_RECURRENCE_TRIGGERED',
    organizationId: undefined,
    resourceType: 'database_row',
    resourceId: rowId,
    metadata: { databaseId: row.databaseId, rule: row.recurrenceRule, newRowId: created.id },
  });

  // Notify the row creator
  try {
    const send = await shouldSendEmail(row.createdById, 'TASK_DUE');
    await createNotification({
      userId: row.createdById,
      type: 'TASK_DUE',
      title: 'Recurring task is due',
      message: 'A recurring row has been automatically created.',
      data: { databaseId: row.databaseId, sourceRowId: row.id },
    });
    if (send) {
      logger.info({ rowId }, 'TASK_DUE email suppressed — no template yet');
    }
  } catch (err) {
    logger.warn(err, 'Failed to create TASK_DUE notification');
  }

  return created;
}

/**
 * Completion-based recurrence: when a row of the series is marked done, make
 * the next row. The series moves to the new row, and the done row becomes a
 * plain row. The done row is claimed with a conditional update in the same
 * transaction, so a second "done" (a re-tick, or two saves at once) creates
 * nothing.
 *
 * Returns the new row, or null if nothing was created.
 */
export async function completeOccurrence(
  rowId: string,
  trigger: CompletionTrigger
): Promise<DatabaseRow | null> {
  const row = await prisma.databaseRow.findUnique({ where: { id: rowId } });
  if (!row || !row.recurrenceRule || row.recurrenceStatus !== 'ACTIVE') return null;
  const rule = row.recurrenceRule;

  const created = await prisma.$transaction(async (tx) => {
    const claim = await tx.databaseRow.updateMany({
      where: { id: row.id, recurrenceStatus: 'ACTIVE', recurrenceRule: rule },
      data: { recurrenceRule: null, recurrenceStatus: null, nextOccurrenceAt: null },
    });
    if (claim.count !== 1) return null;

    // The new row starts not done
    const cells = {
      ...((row.cells as Record<string, unknown> | null) ?? {}),
      [trigger.propertyId]: trigger.kind === 'CHECKBOX' ? false : null,
    };

    return tx.databaseRow.create({
      data: {
        databaseId: row.databaseId,
        createdById: row.createdById,
        position: await nextPosition(tx, row.databaseId),
        cells: cells as Prisma.InputJsonValue,
        recurrenceRule: rule,
        recurrenceStatus: 'ACTIVE',
        nextOccurrenceAt: null,
        recurrenceParentId: row.recurrenceParentId ?? row.id,
      },
    });
  });
  if (!created) return null;

  logAudit({
    action: 'DATABASE_ROW_RECURRENCE_TRIGGERED',
    organizationId: undefined,
    resourceType: 'database_row',
    resourceId: rowId,
    metadata: { databaseId: row.databaseId, rule, newRowId: created.id, on: 'completion' },
  });

  return created;
}

/**
 * Call after a row's cells change. Creates the next occurrence when the
 * completion property goes from not done to done. Saving a row that was
 * already done does nothing.
 */
export async function handleRowCompletion(
  row: Pick<DatabaseRow, 'id' | 'databaseId' | 'recurrenceRule' | 'recurrenceStatus'>,
  cellsBefore: Record<string, unknown>,
  cellsAfter: Record<string, unknown>
): Promise<DatabaseRow | null> {
  if (!row.recurrenceRule || row.recurrenceStatus !== 'ACTIVE') return null;

  const trigger = await getCompletionTrigger(row.databaseId);
  if (!trigger) return null;

  const wasDone = cellsBefore[trigger.propertyId] === trigger.doneValue;
  const isDone = cellsAfter[trigger.propertyId] === trigger.doneValue;
  if (wasDone || !isDone) return null;

  return completeOccurrence(row.id, trigger);
}
