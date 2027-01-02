/**
 * LD-25.3 on PostgreSQL: a write of content that meets the start or the finish of the upgrade.
 * Skipped unless UPGRADE_TEST_DATABASE_URL names a test database. It works in its own schema with
 * a test prefix and in a temporary folder, and deletes only those.
 *
 *   UPGRADE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test upgrade-writes.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { fileEnvelopePrefix } from '@librediary/shared/utils';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type * as Pages from '../../src/modules/pages/pages.service.js';
import type * as DeviceCopies from '../../src/modules/pages/device-copy.service.js';
import type * as Files from '../../src/modules/files/files.service.js';
import type * as Templates from '../../src/modules/templates/templates.service.js';
import type * as Versions from '../../src/modules/collaboration/versions.service.js';

const databaseUrl = process.env.UPGRADE_TEST_DATABASE_URL;
const PREFIX = 't253_';
const SCHEMA = `${PREFIX}writes_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const USER = 'u-admin';
const LINEAGE = 'lineage-1';

const sealedBytes = (size = 40) => Buffer.concat([Buffer.from([1]), randomBytes(size)]);
const sealedText = () => sealedBytes().toString('base64');

describe.skipIf(!databaseUrl)('a write that meets an upgrade', () => {
  let db: PrismaClient;
  /** Plays the upgrade: a transaction that is open while the write runs. */
  let upgrade: pg.Client;
  let root: string;
  let pages: typeof Pages;
  let deviceCopies: typeof DeviceCopies;
  let files: typeof Files;
  let templates: typeof Templates;
  let versions: typeof Versions;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-upgrade-writes-'));
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push'], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: 'pipe',
    });
    url.searchParams.delete('schema');
    url.searchParams.set('options', `-c search_path=${SCHEMA}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema: SCHEMA }),
    });
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('STORAGE_TYPE', 'LOCAL');
    vi.stubEnv('STORAGE_LOCAL_PATH', root);
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    pages = await import('../../src/modules/pages/pages.service.js');
    deviceCopies = await import('../../src/modules/pages/device-copy.service.js');
    files = await import('../../src/modules/files/files.service.js');
    templates = await import('../../src/modules/templates/templates.service.js');
    versions = await import('../../src/modules/collaboration/versions.service.js');
    upgrade = new pg.Client({ connectionString: databaseUrl });
    await upgrade.connect();
    await upgrade.query(`SET search_path TO "${SCHEMA}"`);
    await db.user.create({ data: { id: USER, email: 'u@example.com', emailVerified: true } });
  }, 120_000);

  afterAll(async () => {
    const { destroyHocuspocusServer } =
      await import('../../src/modules/collaboration/hocuspocus.js');
    await destroyHocuspocusServer();
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    await upgrade.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await upgrade.end();
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);

  async function given(
    org: Partial<Prisma.OrganizationUncheckedCreateInput>,
    page: Partial<Prisma.PageUncheckedCreateInput>
  ) {
    fs.rmSync(path.join(root, ORG), { recursive: true, force: true });
    await db.organization.deleteMany();
    await db.organization.create({
      data: {
        id: ORG,
        name: ORG,
        slug: ORG,
        isEncrypted: true,
        members: { create: { userId: USER, role: 'ADMIN' } },
        ...org,
      },
    });
    await db.page.create({ data: { id: 'p', organizationId: ORG, createdById: USER, ...page } });
  }

  /**
   * Run `write` while a step of the upgrade holds the workspace. The write has to wait for it:
   * it must not go by what it read before.
   */
  async function during(steps: string[], write: () => Promise<unknown>): Promise<unknown> {
    await upgrade.query('BEGIN');
    let settled = false;
    let result: Promise<unknown>;
    try {
      for (const step of steps) await upgrade.query(step);
      result = write().then(
        (value) => value,
        (error: unknown) => error
      );
      void result.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    } finally {
      await upgrade.query('COMMIT');
    }
    return result;
  }

  const START = `UPDATE "Organization" SET "keyEpoch" = 2, "contentFormat" = 2,
    "contentUpgradeStartedAt" = now()`;
  const FINISH = `UPDATE "Organization" SET "contentUpgradedAt" = now()`;
  const live = { syncState: 'SYNCED' as const, yjsLineage: LINEAGE };
  const counts = async () => ({
    versions: await db.pageVersion.count(),
    copies: await db.pageContentBackup.count(),
    files: await db.file.count(),
    objects: fs.existsSync(path.join(root, ORG)) ? fs.readdirSync(path.join(root, ORG)) : [],
  });
  const NOTHING = { versions: 0, copies: 0, files: 0, objects: [] };

  describe('content that a browser sealed with the old key, at the start', () => {
    const save = (input: object) =>
      pages.updatePage(ORG, 'p', USER, {
        htmlContent: sealedText(),
        expectedRevision: 0,
        ...input,
      });
    it.each<[string, Partial<Prisma.PageUncheckedCreateInput>, () => Promise<unknown>]>([
      ['a save of a page that is not live', {}, () => save({})],
      ['a derived save', live, () => save({ derived: true, yjsLineage: LINEAGE })],
      ['an incoming copy', live, () => save({})],
      [
        'a device copy',
        live,
        () =>
          deviceCopies.storeDeviceCopy({
            orgId: ORG,
            pageId: 'p',
            userId: USER,
            format: 'HTML_ENVELOPE',
            payload: Buffer.from(sealedText()).toString('base64'),
            contentHash: 'a'.repeat(64),
            deviceLabel: 'Laptop',
          }),
      ],
      [
        'a file',
        {},
        () => {
          const buffer = Buffer.concat([Buffer.from(fileEnvelopePrefix()), randomBytes(80)]);
          const data = { buffer, originalName: 'a.png', mimeType: 'image/png', size: 100 };
          return files.uploadFile(ORG, USER, data, { encrypted: true });
        },
      ],
    ])('is not stored: %s', async (_name, page, write) => {
      await given({}, page);
      const before = await db.page.findFirstOrThrow();
      expect(await during([START], write)).toMatchObject({
        message: 'KEY_EPOCH_OUTDATED',
        keyEpoch: 2,
      });
      expect(await db.page.findFirstOrThrow()).toEqual(before);
      expect(await counts()).toEqual(NOTHING);
    });
  });

  it('a new page is live when the workspace got format 2 meanwhile', async () => {
    await given({}, {});
    const page = await during([START], () =>
      pages.createPage(ORG, USER, { title: 'New', type: 'canvas' })
    );
    expect(page).toMatchObject({ syncState: 'SYNCED', yjsLineage: expect.any(String) });
  });

  describe('a copy of an item that is converted just before the finish', () => {
    const NEW = sealedText();
    const running = { keyEpoch: 2, contentFormat: 2, contentUpgradeStartedAt: new Date() };
    const convert = (table: string) =>
      `UPDATE "${table}" SET "htmlContent" = '${NEW}', "htmlKeyEpoch" = 2, "yjsState" = '\\x01',
        "yjsFormat" = 2, "yjsKeyEpoch" = 2`;
    const converted = { htmlContent: NEW, htmlKeyEpoch: 2, yjsFormat: 2, yjsKeyEpoch: 2 };
    beforeEach(() => given(running, { htmlContent: sealedText(), title: 'Page' }));

    it.each<[string, () => Promise<unknown>]>([
      ['a version', () => versions.createVersion(ORG, 'p', USER)],
      ['a duplicate', () => pages.duplicatePage(ORG, 'p', USER)],
      ['a template', () => templates.createTemplateFromPage(ORG, USER, 'p')],
    ])('has the new form: %s', async (_name, copy) => {
      expect(await during([FINISH, convert('Page')], copy)).toMatchObject(converted);
    });

    it('has the new form: a page from a template', async () => {
      await db.template.create({
        data: {
          id: 't',
          organizationId: ORG,
          name: 'T',
          createdById: USER,
          htmlContent: sealedText(),
        },
      });
      const copy = () => templates.createPageFromTemplate(ORG, USER, 't');
      expect(await during([FINISH, convert('Template')], copy)).toMatchObject(converted);
    });

    it('does not bring the old key back with a restore', async () => {
      await db.pageVersion.create({
        data: {
          id: 'v',
          pageId: 'p',
          version: 1,
          title: 'V',
          htmlContent: sealedText(),
          createdById: USER,
        },
      });
      const restore = () => versions.restoreVersion(ORG, 'p', 'v', USER, { expectedRevision: 0 });
      expect(await during([FINISH], restore)).toMatchObject({ message: 'KEY_EPOCH_OUTDATED' });
      expect(await db.page.findFirstOrThrow()).toMatchObject({ contentRevision: 0 });
      expect(await db.pageVersion.count()).toBe(1);
    });
  });
});
