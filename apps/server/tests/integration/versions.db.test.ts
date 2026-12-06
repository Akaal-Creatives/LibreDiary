/**
 * Versions hold the saved text and a restore changes it, on PostgreSQL. Skipped
 * unless VERSIONS_TEST_DATABASE_URL names a test database. It works in its own
 * schema with a test prefix and drops only that.
 *
 *   VERSIONS_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test versions.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.VERSIONS_TEST_DATABASE_URL;
const PREFIX = 't30_';
const SCHEMA = `${PREFIX}versions_${process.pid}`;
const WRITER = 'u-writer';
const VIEWER = 'u-viewer';

// Two strings of the form an encrypted workspace stores: version byte, then bytes
const sealedForm = (text: string) => Buffer.from(`\x01${text}`).toString('base64');
const SEALED_OLD = sealedForm('ciphertext of the older body, long enough');
const SEALED_NEW = sealedForm('ciphertext of the newer body, long enough');

function yjsState(text: string): Uint8Array<ArrayBuffer> {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  return new Uint8Array(Y.encodeStateAsUpdate(doc));
}

describe.skipIf(!databaseUrl)('page versions on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: 'pipe',
    });

    url.searchParams.delete('schema');
    url.searchParams.set('options', `-c search_path=${SCHEMA}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema: SCHEMA }),
    });
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    app = await buildApp();
    await app.ready();

    for (const id of [WRITER, VIEWER]) {
      await db.user.create({
        data: { id, email: `${id}@example.com`, name: id, emailVerified: true },
      });
      tokens[id] = (await createSession({ userId: id })).token;
    }
    for (const [id, isEncrypted] of [
      ['plain', false],
      ['sealed', true],
    ] as const) {
      await db.organization.create({ data: { id, name: id, slug: id, isEncrypted } });
      for (const userId of [WRITER, VIEWER]) {
        await db.organizationMember.create({
          data: { organizationId: id, userId, role: userId === WRITER ? 'OWNER' : 'MEMBER' },
        });
      }
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  });

  const send = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, user = WRITER) =>
    app.inject({
      method,
      url: `/api/v1/organizations/${url}`,
      cookies: { session_token: tokens[user]!, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      ...(payload && { payload }),
    });

  describe.each([
    ['plain', '<p>Older body</p>', '<p>Newer body</p>'],
    ['sealed', SEALED_OLD, SEALED_NEW],
  ])('in the %s workspace', (org, older, newer) => {
    const id = `page-${org}`;
    const versions = `${org}/pages/${id}/versions`;
    const state = yjsState('Frozen text');
    const encrypted = org === 'sealed';

    const page = () => db.page.findUniqueOrThrow({ where: { id } });
    const rows = () =>
      db.pageVersion.findMany({ where: { pageId: id }, orderBy: { version: 'asc' } });

    /** A page with a version of its older text, then edited. */
    let versionId: string;
    beforeEach(async () => {
      await db.page.deleteMany();
      await db.page.create({
        data: {
          id,
          organizationId: org,
          createdById: WRITER,
          title: 'Older title',
          htmlContent: older,
          plainContent: encrypted ? null : 'Older body',
          yjsState: state,
          htmlFromYjs: true,
        },
      });
      const made = await send('POST', versions);
      expect(made.statusCode, made.body).toBe(201);
      versionId = made.json().data.id;
      await db.page.update({
        where: { id },
        data: {
          title: 'Newer title',
          htmlContent: newer,
          plainContent: encrypted ? null : 'Newer body',
          contentRevision: 5,
        },
      });
    });

    const restore = (payload: object, version = versionId, user = WRITER) =>
      send('POST', `${versions}/${version}/restore`, payload, user);

    it('keeps the saved text byte for byte in a new version', async () => {
      expect(await rows()).toMatchObject([
        { version: 1, title: 'Older title', htmlContent: older, beforeRestoreOf: null },
      ]);
    });

    it('lists whether a version has saved text, without the text', async () => {
      const [listed] = (await send('GET', versions)).json().data;

      expect(listed.hasSavedText).toBe(true);
      expect(listed).not.toHaveProperty('htmlContent');
    });

    it('restores the text and keeps the replaced text as a version', async () => {
      const response = await restore({ expectedRevision: 5 });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data).toMatchObject({ htmlContent: older, contentRevision: 6 });
      expect(await page()).toMatchObject({
        title: 'Older title',
        htmlContent: older,
        plainContent: encrypted ? null : 'Older body',
        contentRevision: 6,
        htmlFromYjs: false,
      });
      expect(Buffer.from((await page()).yjsState!)).toEqual(Buffer.from(state));
      expect(await rows()).toMatchObject([
        { version: 1, htmlContent: older },
        { version: 2, title: 'Newer title', htmlContent: newer, beforeRestoreOf: 1 },
      ]);
    });

    it('can bring the replaced text back again', async () => {
      await restore({ expectedRevision: 5 });
      const [, replaced] = await rows();

      expect((await restore({ expectedRevision: 6 }, replaced!.id)).statusCode).toBe(200);
      expect(await page()).toMatchObject({ title: 'Newer title', htmlContent: newer });
    });

    it('writes nothing for an older revision', async () => {
      const before = [await page(), await rows()];

      const response = await restore({ expectedRevision: 4 });

      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatchObject({
        code: 'CONTENT_CHANGED',
        details: { contentRevision: 5 },
      });
      expect([await page(), await rows()]).toEqual(before);
    });

    it('writes nothing when the page goes to the bin during the restore', async () => {
      const run = db.$transaction.bind(db);
      const spy = vi.spyOn(db, '$transaction').mockImplementationOnce((async (work: never) => {
        // After the checks of the request, before the writes
        await db.page.update({ where: { id }, data: { trashedAt: new Date() } });
        return run(work);
      }) as never);

      const response = await restore({ expectedRevision: 5 });

      expect(spy).toHaveBeenCalledOnce();
      spy.mockRestore();
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('PAGE_IN_TRASH');
      expect(await page()).toMatchObject({ htmlContent: newer, contentRevision: 5 });
      expect(await rows()).toHaveLength(1);
    });

    it('refuses a save made from the text that a restore replaced', async () => {
      await restore({ expectedRevision: 5 });

      const response = await send('PATCH', `${org}/pages/${id}`, {
        htmlContent: newer,
        expectedRevision: 5,
      });

      expect(response.statusCode).toBe(409);
      expect((await page()).htmlContent).toBe(older);
    });

    it('lets exactly one of two restores from the same revision through', async () => {
      const responses = await Promise.all([1, 2].map(() => restore({ expectedRevision: 5 })));

      expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await rows()).toHaveLength(2);
    });

    it('needs the revision', async () => {
      const before = [await page(), await rows()];

      const response = await restore({});

      expect(response.statusCode).toBe(428);
      expect([await page(), await rows()]).toEqual(before);
    });

    it('refuses a body for a version that has its own', async () => {
      const before = [await page(), await rows()];

      const response = await restore({ expectedRevision: 5, htmlContent: newer });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('RESTORE_BODY_NOT_ALLOWED');
      expect([await page(), await rows()]).toEqual(before);
    });

    it('refuses a member who can only view', async () => {
      await db.pagePermission.create({
        data: { pageId: id, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
      });
      const before = [await page(), await rows()];

      for (const payload of [{ expectedRevision: 5 }, { expectedRevision: 1 }, {}]) {
        expect((await restore(payload, versionId, VIEWER)).statusCode).toBe(403);
      }
      expect(
        (await send('GET', `${versions}/${versionId}/yjs-state`, undefined, VIEWER)).statusCode
      ).toBe(403);
      expect([await page(), await rows()]).toEqual(before);
    });

    it('leaves page and versions unchanged when a write in the middle fails', async () => {
      // A trigger makes the last write of the transaction fail
      await db.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION fail_title() RETURNS trigger AS $$
         BEGIN IF NEW.title = 'Older title' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END
         $$ LANGUAGE plpgsql`
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER fail_title BEFORE UPDATE ON "Page" FOR EACH ROW EXECUTE FUNCTION fail_title()`
      );
      const before = [await page(), await rows()];
      try {
        expect((await restore({ expectedRevision: 5 })).statusCode).toBe(500);
        expect([await page(), await rows()]).toEqual(before);
      } finally {
        await db.$executeRawUnsafe('DROP TRIGGER fail_title ON "Page"');
      }
    });

    describe('with a version made before versions held text', () => {
      let oldId: string;
      const frozen = yjsState('Very old text');
      beforeEach(async () => {
        oldId = (
          await db.pageVersion.create({
            data: {
              pageId: id,
              version: 2,
              title: 'Ancient',
              yjsState: frozen,
              createdById: WRITER,
            },
          })
        ).id;
      });

      it('sends the restore to the browser', async () => {
        const before = [await page(), await rows()];

        const response = await restore({ expectedRevision: 5 }, oldId);

        expect(response.statusCode).toBe(409);
        expect(response.json().error.code).toBe('RESTORE_IN_BROWSER');
        expect([await page(), await rows()]).toEqual(before);
      });

      it('gives a member who can edit its state, not to be cached', async () => {
        const response = await send('GET', `${versions}/${oldId}/yjs-state`);

        expect(response.statusCode, response.body).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(Buffer.from(response.json().data.state, 'base64')).toEqual(Buffer.from(frozen));
      });

      it('takes the text the browser made and keeps the replaced text', async () => {
        const made = encrypted ? SEALED_OLD : '<p>Very old text</p>';

        const response = await restore({ expectedRevision: 5, htmlContent: made }, oldId);

        expect(response.statusCode, response.body).toBe(200);
        expect(await page()).toMatchObject({
          title: 'Ancient',
          htmlContent: made,
          htmlFromYjs: false,
          contentRevision: 6,
        });
        expect(Buffer.from((await page()).yjsState!)).toEqual(Buffer.from(state));
        expect((await rows()).at(-1)).toMatchObject({ htmlContent: newer, beforeRestoreOf: 2 });
        // The old version itself is as it was
        expect((await rows())[1]).toMatchObject({ htmlContent: null });
      });

      it('refuses text in the wrong form for the workspace', async () => {
        const wrong = encrypted ? '<p>Readable</p>' : SEALED_OLD;
        const before = [await page(), await rows()];

        const response = await restore({ expectedRevision: 5, htmlContent: wrong }, oldId);

        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('CONTENT_FORM_MISMATCH');
        expect([await page(), await rows()]).toEqual(before);
      });
    });

    it('does not restore a canvas', async () => {
      await db.page.update({ where: { id }, data: { type: 'canvas' } });
      const before = [await page(), await rows()];

      const response = await restore({ expectedRevision: 5 });

      expect(response.statusCode).toBe(422);
      expect([await page(), await rows()]).toEqual(before);
    });
  });

  describe('a version stored in the other form', () => {
    const versions = (org: string) => `${org}/pages/page-${org}/versions`;
    const make = async (org: string, htmlContent: string) => {
      await db.page.deleteMany();
      await db.page.create({
        data: { id: `page-${org}`, organizationId: org, createdById: WRITER, title: 'Page' },
      });
      return (
        await db.pageVersion.create({
          data: { pageId: `page-${org}`, version: 1, title: 'V', htmlContent, createdById: WRITER },
        })
      ).id;
    };

    it('is never written as readable text into an encrypted workspace by the server', async () => {
      const id = await make('sealed', '<p>Readable</p>');

      const response = await send('POST', `${versions('sealed')}/${id}/restore`, {
        expectedRevision: 0,
      });

      expect(response.json().error.code).toBe('RESTORE_IN_BROWSER');
      const sealed = await send('POST', `${versions('sealed')}/${id}/restore`, {
        expectedRevision: 0,
        htmlContent: SEALED_OLD,
      });
      expect(sealed.statusCode, sealed.body).toBe(200);
    });

    it('is not written as ciphertext into a plain workspace', async () => {
      const id = await make('plain', SEALED_OLD);

      const response = await send('POST', `${versions('plain')}/${id}/restore`, {
        expectedRevision: 0,
      });

      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('VERSION_UNREADABLE');
    });

    it('loses its ciphertext when encrypted data is purged', async () => {
      const id = await make('sealed', SEALED_OLD);
      const { purgeEncryptedData } =
        await import('../../src/modules/encryption/encryption.service.js');

      // The purge acts only after the grace period of a disabled workspace
      await db.organization.update({
        where: { id: 'sealed' },
        data: { isEncrypted: false, encryptionDisabledAt: new Date(0) },
      });
      await purgeEncryptedData('sealed');
      await db.organization.update({ where: { id: 'sealed' }, data: { isEncrypted: true } });

      expect((await db.pageVersion.findUniqueOrThrow({ where: { id } })).htmlContent).toBeNull();
    });
  });
});
