/**
 * Which items of a workspace the upgrade to content format 2 still has to convert. This is the
 * one place that decides it: the list, the progress, the submit and the finish all ask here.
 *
 * The rule goes by the stored form. A key number alone proves nothing: it says nothing about
 * content that no browser sealed.
 *
 * An item is "exposed" when the server could read a part of it: it is stored readable, or under
 * the key of the server. Every other item is "sealed": with an older key, or not live yet.
 */
import { prisma } from '../../lib/prisma.js';
import { CONTENT_FORMAT_ENVELOPE } from '@librediary/shared/utils';
import { Prisma } from '../../generated/prisma/client.js';
import type { UpgradeItemKind } from '../../generated/prisma/client.js';

export type UpgradeKind = UpgradeItemKind;
export const UPGRADE_KINDS = ['PAGE', 'VERSION', 'TEMPLATE', 'SAVED_COPY', 'FILE'] as const;

export interface UnconvertedItem {
  id: string;
  exposed: boolean;
}

/** An empty text is neither sealed nor readable content. */
const hasText = Prisma.sql`COALESCE(i."htmlContent", '') <> ''`;
const hasState = Prisma.sql`COALESCE(octet_length(i."yjsState"), 0) > 0`;

/**
 * isSealedContent() of the shared package, in SQL. CASE keeps decode() from text that is not
 * base64. 29 bytes: a version byte, an IV and a tag. encode() breaks its lines.
 */
const textIsSealed = Prisma.sql`CASE
  WHEN length(i."htmlContent") % 4 <> 0 OR i."htmlContent" !~ '^[A-Za-z0-9+/]+={0,2}$' THEN false
  ELSE octet_length(decode(i."htmlContent", 'base64')) >= 29
    AND get_byte(decode(i."htmlContent", 'base64'), 0) = 1
    AND replace(encode(decode(i."htmlContent", 'base64'), 'base64'), E'\n', '') = i."htmlContent"
  END`;

interface Rule {
  from: Prisma.Sql;
  exposed: Prisma.Sql;
  /** Not with the present key, or not in the form that format 2 needs. */
  outdated: Prisma.Sql;
}

/** For the tables that hold a saved text and a Yjs state. */
const bodyExposed = Prisma.sql`(${hasText} AND NOT (${textIsSealed}))
  OR (${hasState} AND i."yjsFormat" <> ${CONTENT_FORMAT_ENVELOPE})`;
const bodyOutdated = Prisma.sql`(${hasText} AND i."htmlKeyEpoch" <> o."keyEpoch")
  OR (${hasState} AND i."yjsKeyEpoch" <> o."keyEpoch")`;

const inWorkspace = Prisma.sql`JOIN "Organization" o ON o."id" = i."organizationId"`;

const RULES: Record<UpgradeKind, Rule> = {
  PAGE: {
    from: Prisma.sql`"Page" i ${inWorkspace}`,
    exposed: bodyExposed,
    // A page that is not live has no state to sync: the job builds it
    outdated: Prisma.sql`${bodyOutdated} OR i."syncState" = 'LEGACY'`,
  },
  VERSION: {
    from: Prisma.sql`"PageVersion" i JOIN "Page" p ON p."id" = i."pageId"
      JOIN "Organization" o ON o."id" = p."organizationId"`,
    exposed: bodyExposed,
    outdated: bodyOutdated,
  },
  TEMPLATE: {
    // A built-in template is public content
    from: Prisma.sql`(SELECT * FROM "Template" WHERE NOT "isBuiltIn") i ${inWorkspace}`,
    exposed: bodyExposed,
    outdated: bodyOutdated,
  },
  SAVED_COPY: {
    from: Prisma.sql`"PageContentBackup" i ${inWorkspace}`,
    exposed: Prisma.sql`i."payloadFormat" NOT IN ('HTML_ENVELOPE', 'YJS_CLIENT_ENCRYPTED')`,
    outdated: Prisma.sql`i."keyEpoch" <> o."keyEpoch"`,
  },
  FILE: {
    // The logo stays readable (D-8): a file that the workspace names, and that is on no page
    from: Prisma.sql`"File" i JOIN "Organization" o ON o."id" = i."organizationId"
      AND NOT (i."pageId" IS NULL
        AND right(COALESCE(o."logoUrl", ''), length(i."storagePath")) = i."storagePath")`,
    exposed: Prisma.sql`NOT i."encrypted" OR i."replacedPath" IS NOT NULL`,
    outdated: Prisma.sql`i."keyEpoch" <> o."keyEpoch"`,
  },
};

/** The items of one kind that are not converted, in the order of their ids. `id`: only that one. */
export async function listUnconverted(
  organizationId: string,
  kind: UpgradeKind,
  { limit, afterId, id }: { limit: number; afterId?: string; id?: string },
  db: Prisma.TransactionClient = prisma
): Promise<UnconvertedItem[]> {
  const { from, exposed, outdated } = RULES[kind];
  const after = afterId === undefined ? Prisma.empty : Prisma.sql`AND i."id" > ${afterId}`;
  const only = id === undefined ? Prisma.empty : Prisma.sql`AND i."id" = ${id}`;
  return db.$queryRaw<UnconvertedItem[]>`
    SELECT i."id", (${exposed}) AS "exposed"
    FROM ${from}
    WHERE o."id" = ${organizationId} AND ((${exposed}) OR (${outdated})) ${after} ${only}
    ORDER BY i."id" LIMIT ${limit}`;
}

export type UnconvertedCounts = Record<UpgradeKind, { exposed: number; sealed: number }>;

/** How many items of each kind are not converted. */
export async function countUnconverted(
  organizationId: string,
  db: Prisma.TransactionClient = prisma
): Promise<UnconvertedCounts> {
  const counts = {} as UnconvertedCounts;
  // One after the other: a transaction has one connection
  for (const kind of UPGRADE_KINDS) {
    const { from, exposed, outdated } = RULES[kind];
    const [row] = await db.$queryRaw<{ exposed: number; sealed: number }[]>`
      SELECT (count(*) FILTER (WHERE ${exposed}))::int AS "exposed",
        (count(*) FILTER (WHERE NOT (${exposed})))::int AS "sealed"
      FROM ${from}
      WHERE o."id" = ${organizationId} AND ((${exposed}) OR (${outdated}))`;
    if (!row) throw new Error('A count gave no row');
    counts[kind] = row;
  }
  return counts;
}
