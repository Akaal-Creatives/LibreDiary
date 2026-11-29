import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { viewTypeSchema } from '@librediary/shared';

/**
 * 011_gantt_view_type.sql must only add the GANTT value to ViewType, and the
 * value must match the Prisma schema and the shared schema. The static checks
 * always run. The database check runs when MIGRATION_TEST_DATABASE_URL names a
 * test database; it works on a prefixed copy of the enum and a prefixed table,
 * and drops only those.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '../../../..');
const MIGRATION = readFileSync(
  join(serverRoot, 'prisma/migrations/011_gantt_view_type.sql'),
  'utf-8'
);
const SCHEMA = readFileSync(join(serverRoot, 'prisma/schema.prisma'), 'utf-8');
const statements = MIGRATION.replace(/--.*$/gm, '').trim();

describe('011_gantt_view_type.sql is additive', () => {
  it('only adds one enum value', () => {
    expect(statements).toBe(`ALTER TYPE "ViewType" ADD VALUE IF NOT EXISTS 'GANTT';`);
  });

  it('matches the Prisma enum and the shared view types', () => {
    const values = SCHEMA.match(/enum ViewType \{([\s\S]*?)\}/)?.[1]
      ?.trim()
      .split(/\s+/);
    expect(values).toEqual(['TABLE', 'KANBAN', 'CALENDAR', 'GALLERY', 'GANTT']);
    expect(viewTypeSchema.options).toEqual(values);
  });
});

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
const PREFIX = 't32_';
const prefixedMigration = MIGRATION.replaceAll('"ViewType"', `"${PREFIX}ViewType"`);

describe.skipIf(!databaseUrl)('011_gantt_view_type.sql on PostgreSQL', () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  const table = `"${PREFIX}DatabaseView"`;
  const type = `"${PREFIX}ViewType"`;

  async function dropPrefixed() {
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await client.query(`DROP TYPE IF EXISTS ${type}`);
  }

  beforeAll(async () => {
    await client.connect();
    await dropPrefixed();
    // ViewType and a view table as they were before the migration
    await client.query(`CREATE TYPE ${type} AS ENUM ('TABLE', 'KANBAN', 'CALENDAR', 'GALLERY')`);
    await client.query(`CREATE TABLE ${table} ("id" TEXT PRIMARY KEY, "type" ${type} NOT NULL)`);
    await client.query(`INSERT INTO ${table} VALUES ('v1', 'TABLE'), ('v2', 'CALENDAR')`);
  });

  afterAll(async () => {
    await dropPrefixed();
    await client.end();
  });

  it('adds GANTT, keeps existing views and runs twice without harm', async () => {
    await client.query(prefixedMigration);
    await client.query(prefixedMigration); // the runner applies every file on each deploy

    const values = await client.query<{ v: string }>(
      `SELECT unnest(enum_range(NULL::${type}))::text AS v`
    );
    expect(values.rows.map((r) => r.v)).toEqual([
      'TABLE',
      'KANBAN',
      'CALENDAR',
      'GALLERY',
      'GANTT',
    ]);

    await client.query(`INSERT INTO ${table} VALUES ('v3', 'GANTT')`);
    const rows = await client.query(
      `SELECT "id", "type"::text AS type FROM ${table} ORDER BY "id"`
    );
    expect(rows.rows).toEqual([
      { id: 'v1', type: 'TABLE' },
      { id: 'v2', type: 'CALENDAR' },
      { id: 'v3', type: 'GANTT' },
    ]);
  });

  it('still refuses an unknown view type', async () => {
    await expect(client.query(`INSERT INTO ${table} VALUES ('v4', 'TIMELINE')`)).rejects.toThrow(
      /invalid input value for enum/
    );
  });
});
