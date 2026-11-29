import { prisma } from '../../lib/prisma.js';

/** The row, checked to belong to a database of the organisation. */
export async function findRowInOrg(orgId: string, databaseId: string, rowId: string) {
  const database = await prisma.database.findFirst({
    where: { id: databaseId, organizationId: orgId },
  });
  if (!database) throw new Error('DATABASE_NOT_FOUND');

  const row = await prisma.databaseRow.findFirst({ where: { id: rowId, databaseId } });
  if (!row) throw new Error('ROW_NOT_FOUND');
  return row;
}
