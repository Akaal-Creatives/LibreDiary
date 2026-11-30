import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

/**
 * 012_database_row_version.sql must be additive: one new column with a
 * default, and a trigger that bumps it when the cells change. The static
 * checks always run. The database check runs when MIGRATION_TEST_DATABASE_URL
 * names a test database; it works on a prefixed table, function and trigger,
 * and drops only those.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '../../../..');
const MIGRATION = readFileSync(
  join(serverRoot, 'prisma/migrations/012_database_row_version.sql'),
  'utf-8'
);
const SCHEMA = readFileSync(join(serverRoot, 'prisma/schema.prisma'), 'utf-8');
const statements = MIGRATION.replace(/--.*$/gm, '');

describe('012_database_row_version.sql is additive', () => {
  it('never drops or rewrites data', () => {
    expect(statements).not.toMatch(/\b(DROP\s+(TABLE|COLUMN)|DELETE|TRUNCATE|UPDATE\s+")/i);
    expect(statements).toMatch(
      /ALTER TABLE "DatabaseRow" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;/
    );
  });

  it('matches the Prisma model', () => {
    const model = SCHEMA.match(/model DatabaseRow \{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(model).toMatch(/^\s*version\s+Int\s+@default\(0\)/m);
  });
});

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
const PREFIX = 't25_';
const prefixedMigration = MIGRATION.replaceAll('"DatabaseRow', `"${PREFIX}DatabaseRow`);

describe.skipIf(!databaseUrl)('012_database_row_version.sql on PostgreSQL', () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  const table = `"${PREFIX}DatabaseRow"`;

  async function dropPrefixed() {
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await client.query(`DROP FUNCTION IF EXISTS "${PREFIX}DatabaseRow_bump_version"()`);
  }

  beforeAll(async () => {
    await client.connect();
    await dropPrefixed();
    // The row table as it was before the migration
    await client.query(
      `CREATE TABLE ${table} ("id" TEXT PRIMARY KEY, "cells" JSONB NOT NULL DEFAULT '{}', "position" INTEGER NOT NULL DEFAULT 0)`
    );
    await client.query(
      `INSERT INTO ${table} VALUES ('r1', '{"a": 1}', 0), ('r2', '{"b": [1, 2]}', 1)`
    );
  });

  afterAll(async () => {
    await dropPrefixed();
    await client.end();
  });

  it('keeps existing rows unchanged at version 0 and runs twice without harm', async () => {
    await client.query(prefixedMigration);
    await client.query(prefixedMigration); // the runner applies every file on each deploy

    const rows = await client.query(
      `SELECT "id", "cells", "position", "version" FROM ${table} ORDER BY "id"`
    );
    expect(rows.rows).toEqual([
      { id: 'r1', cells: { a: 1 }, position: 0, version: 0 },
      { id: 'r2', cells: { b: [1, 2] }, position: 1, version: 0 },
    ]);
  });

  it('bumps the version when the cells change, and only then', async () => {
    await client.query(`UPDATE ${table} SET "cells" = '{"a": 2}' WHERE "id" = 'r1'`);
    await client.query(`UPDATE ${table} SET "position" = 5 WHERE "id" = 'r1'`);
    await client.query(`UPDATE ${table} SET "cells" = '{"a": 2}' WHERE "id" = 'r1'`);

    const { rows } = await client.query(`SELECT "version" FROM ${table} WHERE "id" = 'r1'`);
    expect(rows[0].version).toBe(1);
  });

  it('ignores a version that a writer sets by hand', async () => {
    await client.query(`UPDATE ${table} SET "cells" = '{"a": 3}', "version" = 0 WHERE "id" = 'r1'`);
    let { rows } = await client.query(`SELECT "version" FROM ${table} WHERE "id" = 'r1'`);
    expect(rows[0].version).toBe(2);

    await client.query(`UPDATE ${table} SET "version" = 99 WHERE "id" = 'r1'`);
    ({ rows } = await client.query(`SELECT "version" FROM ${table} WHERE "id" = 'r1'`));
    expect(rows[0].version).toBe(2);
  });
});
