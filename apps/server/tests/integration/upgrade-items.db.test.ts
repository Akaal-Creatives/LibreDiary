/**
 * LD-25.3 on PostgreSQL: which items the upgrade to content format 2 still has to convert, and
 * which of them the server could read. Skipped unless UPGRADE_TEST_DATABASE_URL names a test
 * database. It works in its own schema with a test prefix and drops only that.
 *
 *   UPGRADE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test upgrade-items.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { isSealedContent } from '@librediary/shared/utils';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type * as UpgradeItems from '../../src/modules/encryption/upgrade-items.js';

const databaseUrl = process.env.UPGRADE_TEST_DATABASE_URL;
const PREFIX = 't253_';
const SCHEMA = `${PREFIX}items_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const OTHER = 'org-2';
const USER = 'u-owner';
const PRESENT = 2;
const OLD = 1;

const SEALED = Buffer.from(`\x01${'s'.repeat(40)}`).toString('base64');
const PLAIN = '<p>readable</p>';
const BYTES = new Uint8Array([1, 2, 3]);
const EMPTY = new Uint8Array(0);

describe.skipIf(!databaseUrl)('items that the upgrade has to convert', () => {
  let db: PrismaClient;
  let sql: pg.Client;
  let items: typeof UpgradeItems;

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push'], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: 'pipe',
    });
    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`SET search_path TO "${SCHEMA}"`);
    url.searchParams.delete('schema');
    url.searchParams.set('options', `-c search_path=${SCHEMA}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema: SCHEMA }),
    });
    vi.stubEnv('DATABASE_URL', url.toString());
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    items = await import('../../src/modules/encryption/upgrade-items.js');

    await db.user.create({
      data: { id: USER, email: 'o@example.com', name: 'Owner', emailVerified: true },
    });
    for (const id of [ORG, OTHER]) {
      await db.organization.create({
        data: { id, name: id, slug: id, isEncrypted: true, contentFormat: 2, keyEpoch: PRESENT },
      });
    }
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await sql?.end();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(async () => {
    await db.page.deleteMany();
    await db.template.deleteMany();
    await db.file.deleteMany();
    await db.organization.updateMany({ data: { logoUrl: null } });
  });

  const page = (data: Partial<Prisma.PageUncheckedCreateInput> = {}) =>
    db.page.create({
      data: { id: 'p', organizationId: ORG, createdById: USER, syncState: 'SYNCED', ...data },
    });
  /** What the rule says about the one item: null when it is converted. */
  const found = async (kind: UpgradeItems.UpgradeKind) => {
    const list = await items.listUnconverted(ORG, kind, { limit: 10 });
    expect(list.length).toBeLessThanOrEqual(1);
    return list[0] ? (list[0].exposed ? 'exposed' : 'sealed') : null;
  };

  it('applies the SQL file over the pushed schema, also two times', async () => {
    const file = join(SERVER_DIR, 'prisma/migrations/018_content_upgrade.sql');
    const text = readFileSync(file, 'utf8');
    await sql.query(text);
    await expect(sql.query(text)).resolves.toBeDefined();
  });

  it('tells sealed text from readable text as isSealedContent() does', async () => {
    const texts = [
      SEALED,
      PLAIN,
      '',
      'AQ',
      'word',
      SEALED.slice(0, -1),
      `${SEALED}====`,
      `${SEALED}\n`,
      ` ${SEALED}`,
      SEALED.replace(/=+$/, ''),
      Buffer.from(`\x02${'s'.repeat(40)}`).toString('base64'),
      Buffer.from(`\x01${'s'.repeat(27)}`).toString('base64'),
      Buffer.from(`\x01${'s'.repeat(28)}`).toString('base64'),
      // Long enough for line breaks in the output of encode()
      Buffer.from(`\x01${'s'.repeat(5000)}`).toString('base64'),
      // Stray bits behind the last whole byte
      `${Buffer.from(`\x01${'s'.repeat(39)}`)
        .toString('base64')
        .slice(0, -3)}B==`,
      'ÄÖ'.repeat(30),
    ];
    for (const text of texts) {
      await db.page.deleteMany();
      await page({ htmlContent: text, htmlKeyEpoch: PRESENT });
      const readable = text !== '' && !isSealedContent(text);
      expect(await found('PAGE'), JSON.stringify(text.slice(0, 60))).toBe(
        readable ? 'exposed' : null
      );
    }
  });

  describe('a page', () => {
    it.each<[string, Partial<Prisma.PageUncheckedCreateInput>, 'exposed' | 'sealed' | null]>([
      ['live and empty', {}, null],
      ['with a state of no bytes', { yjsState: EMPTY }, null],
      [
        'sealed with the present key',
        {
          htmlContent: SEALED,
          htmlKeyEpoch: PRESENT,
          yjsState: BYTES,
          yjsFormat: 2,
          yjsKeyEpoch: PRESENT,
        },
        null,
      ],
      ['with text of the old key', { htmlContent: SEALED, htmlKeyEpoch: OLD }, 'sealed'],
      ['with an old envelope', { yjsState: BYTES, yjsFormat: 2, yjsKeyEpoch: OLD }, 'sealed'],
      ['with a state that the server can open', { yjsState: BYTES, yjsFormat: 1 }, 'exposed'],
      // The number says nothing about content that no browser sealed
      [
        'with a readable state and the present number',
        { yjsState: BYTES, yjsFormat: 1, yjsKeyEpoch: PRESENT },
        'exposed',
      ],
      ['with readable text', { htmlContent: PLAIN, htmlKeyEpoch: PRESENT }, 'exposed'],
      [
        'with sealed text and a readable state',
        { htmlContent: SEALED, htmlKeyEpoch: PRESENT, yjsState: BYTES },
        'exposed',
      ],
      ['in the trash', { htmlContent: PLAIN, trashedAt: new Date() }, 'exposed'],
      // Not live yet: its state has to be built
      [
        'not live, sealed with the present key',
        { syncState: 'LEGACY', htmlContent: SEALED, htmlKeyEpoch: PRESENT },
        'sealed',
      ],
      ['not live and empty', { syncState: 'LEGACY' }, 'sealed'],
      [
        'that waits for a choice, with both texts sealed',
        {
          syncState: 'NEEDS_CHOICE',
          htmlContent: SEALED,
          htmlKeyEpoch: PRESENT,
          yjsState: BYTES,
          yjsFormat: 2,
          yjsKeyEpoch: PRESENT,
        },
        null,
      ],
      ['of another workspace', { organizationId: OTHER, htmlContent: PLAIN }, null],
    ])('%s', async (_name, data, expected) => {
      await page(data);
      expect(await found('PAGE')).toBe(expected);
    });
  });

  it.each<[string, Partial<Prisma.PageVersionUncheckedCreateInput>, string | null]>([
    ['sealed', { htmlContent: SEALED, htmlKeyEpoch: PRESENT }, null],
    ['of the old key', { htmlContent: SEALED, htmlKeyEpoch: OLD }, 'sealed'],
    ['readable', { yjsState: BYTES }, 'exposed'],
    ['empty', {}, null],
  ])('a version: %s, also of a page in the trash', async (_name, data, expected) => {
    await page({ trashedAt: new Date() });
    await db.pageVersion.create({
      data: { pageId: 'p', version: 1, title: 'v', createdById: USER, ...data },
    });
    expect(await found('VERSION')).toBe(expected);
  });

  it.each<[string, Partial<Prisma.TemplateUncheckedCreateInput>, string | null]>([
    ['readable', { htmlContent: PLAIN }, 'exposed'],
    ['of the old key', { htmlContent: SEALED, htmlKeyEpoch: OLD }, 'sealed'],
    // Built-in templates are public content
    ['readable and built in', { htmlContent: PLAIN, isBuiltIn: true }, null],
  ])('a template: %s', async (_name, data, expected) => {
    await db.template.create({
      data: { organizationId: ORG, name: 't', createdById: USER, ...data },
    });
    expect(await found('TEMPLATE')).toBe(expected);
  });

  it.each<[Prisma.PageContentBackupUncheckedCreateInput['payloadFormat'], number, string | null]>([
    ['HTML_PLAIN', PRESENT, 'exposed'],
    ['YJS_PLAIN', PRESENT, 'exposed'],
    ['YJS_LDYE', PRESENT, 'exposed'],
    ['HTML_ENVELOPE', OLD, 'sealed'],
    ['YJS_CLIENT_ENCRYPTED', OLD, 'sealed'],
    ['HTML_ENVELOPE', PRESENT, null],
    ['YJS_CLIENT_ENCRYPTED', PRESENT, null],
  ])('a saved copy: %s with number %i', async (payloadFormat, keyEpoch, expected) => {
    await page();
    await db.pageContentBackup.create({
      data: {
        organizationId: ORG,
        pageId: 'p',
        // Seen by its sender only, but the server can read it as well
        kind: 'DEVICE_COPY',
        reason: 'DEVICE_MERGE',
        payloadFormat,
        keyEpoch,
        payload: BYTES,
        contentHash: 'h',
        createdById: USER,
      },
    });
    expect(await found('SAVED_COPY')).toBe(expected);
  });

  describe('a file', () => {
    const file = (data: Partial<Prisma.FileUncheckedCreateInput>) =>
      db.file.create({
        data: {
          organizationId: ORG,
          name: 'a.png',
          originalName: 'a.png',
          mimeType: 'image/png',
          size: 3,
          storageType: 'LOCAL',
          storagePath: `${ORG}/a.png`,
          uploadedById: USER,
          ...data,
        },
      });

    it.each<[string, Partial<Prisma.FileUncheckedCreateInput>, string | null]>([
      ['sealed with the present key', { encrypted: true, keyEpoch: PRESENT }, null],
      ['sealed with the old key', { encrypted: true, keyEpoch: OLD }, 'sealed'],
      // The server cannot tell the old sealed form from a readable file
      ['without the mark', { keyEpoch: PRESENT }, 'exposed'],
      [
        'whose replaced bytes are still stored',
        { encrypted: true, keyEpoch: PRESENT, replacedPath: `${ORG}/old.png` },
        'exposed',
      ],
    ])('%s', async (_name, data, expected) => {
      await file(data);
      expect(await found('FILE')).toBe(expected);
    });

    it('that is the present logo stays readable', async () => {
      await db.organization.update({
        where: { id: ORG },
        data: { logoUrl: `/uploads/${ORG}/a.png` },
      });
      await file({});
      expect(await found('FILE')).toBeNull();
    });

    it('that is the logo and is also on a page is converted', async () => {
      await db.organization.update({
        where: { id: ORG },
        data: { logoUrl: `/uploads/${ORG}/a.png` },
      });
      await page();
      await file({ pageId: 'p' });
      expect(await found('FILE')).toBe('exposed');
    });
  });

  it('lists in steps, and counts the same items', async () => {
    for (const id of ['a', 'b', 'c']) await page({ id, htmlContent: PLAIN });
    await page({ id: 'd', htmlContent: SEALED, htmlKeyEpoch: OLD });
    const first = await items.listUnconverted(ORG, 'PAGE', { limit: 3 });
    const rest = await items.listUnconverted(ORG, 'PAGE', { limit: 3, afterId: 'c' });
    expect([...first, ...rest].map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
    expect(await items.countUnconverted(ORG)).toEqual({
      PAGE: { exposed: 3, sealed: 1 },
      VERSION: { exposed: 0, sealed: 0 },
      TEMPLATE: { exposed: 0, sealed: 0 },
      SAVED_COPY: { exposed: 0, sealed: 0 },
      FILE: { exposed: 0, sealed: 0 },
    });
  });
});
