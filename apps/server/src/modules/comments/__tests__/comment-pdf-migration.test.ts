import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

/**
 * 010_comment_pdf_page.sql must only add to the Comment table: existing
 * comments keep every value. The static checks always run. The database
 * check runs when MIGRATION_TEST_DATABASE_URL names a test database; it
 * works on prefixed copies of the table and drops only those.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '../../../..');
const MIGRATION = readFileSync(
  join(serverRoot, 'prisma/migrations/010_comment_pdf_page.sql'),
  'utf-8'
);
const SCHEMA = readFileSync(join(serverRoot, 'prisma/schema.prisma'), 'utf-8');

/** SQL with comments removed, so the checks read statements only. */
const statements = MIGRATION.replace(/--.*$/gm, '');

describe('010_comment_pdf_page.sql is additive', () => {
  it('adds two nullable columns and changes nothing else', () => {
    expect(statements).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i);
    expect(statements).not.toMatch(/ALTER\s+COLUMN/i);
    const added = [...statements.matchAll(/ADD COLUMN IF NOT EXISTS\s+"(\w+)"\s+([^;]+);/g)];
    expect(added.map((m) => m[1])).toEqual(['fileId', 'pdfPage']);
    for (const [, , definition] of added) {
      expect(definition).not.toMatch(/NOT NULL|DEFAULT/i);
    }
  });

  it('matches optional fields in the Prisma schema', () => {
    const model = SCHEMA.match(/model Comment \{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(model).toMatch(/^\s*fileId\s+String\?/m);
    expect(model).toMatch(/^\s*pdfPage\s+Int\?/m);
    expect(model).toContain('@@index([pageId, fileId])');
    expect(statements).toContain('"Comment_pageId_fileId_idx"');
  });
});

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
const PREFIX = 't185_';

/** The migration, pointed at the prefixed copy of the table. */
const prefixedMigration = MIGRATION.replaceAll('"Comment"', `"${PREFIX}Comment"`)
  .replaceAll('"Comment_', `"${PREFIX}Comment_`)
  .replaceAll("'Comment_", `'${PREFIX}Comment_`);

describe.skipIf(!databaseUrl)('010_comment_pdf_page.sql on PostgreSQL', () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  const table = `"${PREFIX}Comment"`;

  async function dropPrefixed() {
    const { rows } = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE $1`,
      [`${PREFIX}%`]
    );
    for (const { tablename } of rows) {
      await client.query(`DROP TABLE IF EXISTS "${tablename}"`);
    }
  }

  beforeAll(async () => {
    await client.connect();
    await dropPrefixed();
    // The Comment table as it was before the migration
    await client.query(`CREATE TABLE ${table} (
      "id" TEXT PRIMARY KEY,
      "pageId" TEXT NOT NULL,
      "parentId" TEXT,
      "blockId" TEXT,
      "content" TEXT NOT NULL,
      "isResolved" BOOLEAN NOT NULL DEFAULT false,
      "resolvedAt" TIMESTAMP(3),
      "resolvedById" TEXT,
      "createdById" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )`);
    await client.query(
      `INSERT INTO ${table} ("id","pageId","parentId","blockId","content","isResolved","resolvedAt","resolvedById","createdById","createdAt","updatedAt") VALUES
       ('c1','p1',NULL,NULL,'Top level',false,NULL,NULL,'u1','2026-11-01 10:00:00','2026-11-01 10:00:00'),
       ('c2','p1','c1','block-9','Reply @anna',true,'2026-11-02 09:30:00','u2','u2','2026-11-02 09:00:00','2026-11-02 09:30:00')`
    );
  });

  afterAll(async () => {
    await dropPrefixed();
    await client.end();
  });

  it('keeps every existing comment value and runs twice without harm', async () => {
    const before = await client.query(`SELECT * FROM ${table} ORDER BY "id"`);

    await client.query(prefixedMigration);
    await client.query(prefixedMigration); // the runner applies every file on each deploy

    const after = await client.query(`SELECT * FROM ${table} ORDER BY "id"`);
    expect(after.rows).toEqual(before.rows.map((row) => ({ ...row, fileId: null, pdfPage: null })));
  });

  it('accepts a PDF page comment and refuses half a target or page 0', async () => {
    const insert = (id: string, fileId: string | null, pdfPage: number | null) =>
      client.query(
        `INSERT INTO ${table} ("id","pageId","content","createdById","updatedAt","fileId","pdfPage")
         VALUES ($1,'p1','x','u1',CURRENT_TIMESTAMP,$2,$3)`,
        [id, fileId, pdfPage]
      );

    await expect(insert('ok', 'f1', 3)).resolves.toBeDefined();
    await expect(insert('no-page', 'f1', null)).rejects.toThrow(/pdf_target_check/);
    await expect(insert('no-file', null, 2)).rejects.toThrow(/pdf_target_check/);
    await expect(insert('page-0', 'f1', 0)).rejects.toThrow(/pdf_target_check/);
  });
});
