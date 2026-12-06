/**
 * "A page body is replaced only by a save made from it", against PostgreSQL,
 * through the real application. Runs when BODY_REVISION_TEST_DATABASE_URL names
 * a test database. It works in its own schema with a test prefix and drops
 * only that.
 *
 *   BODY_REVISION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test body-revision
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.BODY_REVISION_TEST_DATABASE_URL;
const PREFIX = 't28_';
const SCHEMA = `${PREFIX}body_revision_${process.pid}`;
const USER = 'u-writer';

function yjsState(text?: string): Uint8Array<ArrayBuffer> {
  const doc = new Y.Doc();
  if (text) {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
  }
  return new Uint8Array(Y.encodeStateAsUpdate(doc));
}

describe.skipIf(!databaseUrl)('page body revision on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let token: string;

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

    await db.user.create({
      data: { id: USER, email: `${USER}@example.com`, name: USER, emailVerified: true },
    });
    for (const [id, isEncrypted] of [
      ['plain', false],
      ['sealed', true],
    ] as const) {
      await db.organization.create({ data: { id, name: id, slug: id, isEncrypted } });
      await db.organizationMember.create({
        data: { organizationId: id, userId: USER, role: 'OWNER' },
      });
    }
    token = (await createSession({ userId: USER })).token;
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

  describe.each(['plain', 'sealed'])('in the %s workspace', (org) => {
    const id = `page-${org}`;

    beforeEach(async () => {
      await db.page.deleteMany();
      await db.page.create({
        data: {
          id,
          organizationId: org,
          createdById: USER,
          title: 'Page',
          htmlContent: 'stored body',
          plainContent: 'stored plain',
        },
      });
    });

    const patch = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/organizations/${org}/pages/${id}`,
        cookies: { session_token: token, csrf_token: 'csrf' },
        headers: { 'x-csrf-token': 'csrf' },
        payload,
      });
    const stored = () => db.page.findUniqueOrThrow({ where: { id } });
    const setBody = (htmlContent: string | null, state: Uint8Array<ArrayBuffer> | null = null) =>
      db.page.update({ where: { id }, data: { htmlContent, yjsState: state } });

    it('stores a save made from the present revision and counts it', async () => {
      const response = await patch({ htmlContent: 'next body', expectedRevision: 0 });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.page.contentRevision).toBe(1);
      expect(await stored()).toMatchObject({ htmlContent: 'next body', contentRevision: 1 });
    });

    it('refuses an older revision and changes nothing', async () => {
      await patch({ htmlContent: 'first', expectedRevision: 0 });
      const before = await stored();

      const response = await patch({ htmlContent: 'stale', title: 'Stale', expectedRevision: 0 });

      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatchObject({
        code: 'CONTENT_CHANGED',
        details: { contentRevision: 1 },
      });
      expect(await stored()).toEqual(before);
    });

    it.each([null, ''])('refuses an older revision that would clear it with %j', async (body) => {
      await patch({ htmlContent: 'first', expectedRevision: 0 });

      expect((await patch({ htmlContent: body, expectedRevision: 0 })).statusCode).toBe(409);
      expect((await stored()).htmlContent).toBe('first');
    });

    it('stores exactly one of two saves made at the same moment', async () => {
      for (let round = 0; round < 10; round++) {
        const responses = await Promise.all(
          ['one', 'two'].map((body) => patch({ htmlContent: body, expectedRevision: round }))
        );

        expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        const winner = responses.find((r) => r.statusCode === 200)!.json().data.page;
        expect(await stored()).toMatchObject({
          htmlContent: winner.htmlContent,
          contentRevision: round + 1,
        });
      }
    });

    it.each(['replacement', '', null])('refuses %j with no revision', async (body) => {
      const before = await stored();

      const response = await patch({ htmlContent: body });

      expect(response.statusCode).toBe(428);
      expect(response.json().error.code).toBe('REVISION_REQUIRED');
      expect(await stored()).toEqual(before);
    });

    it.each([null, '', '<p></p>', '<p><br></p>'])(
      'stores a save with no revision when the body is %j',
      async (empty) => {
        await setBody(empty);

        const response = await patch({ htmlContent: 'first words' });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().data.page.contentRevision).toBe(1);
      }
    );

    it('stores exactly one of two saves with no revision on an empty page', async () => {
      await setBody(null);

      const responses = await Promise.all(
        ['one', 'two'].map((body) => patch({ htmlContent: body }))
      );

      expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 428]);
    });

    it('refuses a stale revision even when the body is empty', async () => {
      await patch({ htmlContent: '', expectedRevision: 0 });

      expect((await patch({ htmlContent: 'x', expectedRevision: 0 })).statusCode).toBe(409);
    });

    it('treats a page whose text is only in yjsState as not empty', async () => {
      await setBody(null, yjsState('Imported text'));

      expect((await patch({ htmlContent: 'x' })).statusCode).toBe(428);
      expect((await stored()).htmlContent).toBeNull();
    });

    it.each(['image', 'horizontalRule'])(
      'treats a page whose yjsState holds only a %s as not empty',
      async (node) => {
        const doc = new Y.Doc();
        doc.getXmlFragment('default').insert(0, [new Y.XmlElement(node)]);
        await setBody(null, new Uint8Array(Y.encodeStateAsUpdate(doc)));

        expect((await patch({ htmlContent: 'x' })).statusCode).toBe(428);
      }
    );

    it('treats a page with an empty yjsState as empty', async () => {
      await setBody(null, yjsState());

      expect((await patch({ htmlContent: 'x' })).statusCode).toBe(200);
    });

    it.each([{ title: 'New' }, { icon: 'x' }, { coverUrl: '/c.png' }])(
      'saves %j with no revision and does not count it',
      async (change) => {
        const response = await patch(change);

        expect(response.statusCode, response.body).toBe(200);
        expect(await stored()).toMatchObject({ ...change, contentRevision: 0 });
      }
    );

    it('rejects a revision that is not a whole number from zero', async () => {
      for (const expectedRevision of [-1, 0.5, '0', null]) {
        expect((await patch({ htmlContent: 'x', expectedRevision })).statusCode).toBe(400);
      }
    });

    it('sends the revision with the page and its ancestors', async () => {
      await patch({ htmlContent: 'next', expectedRevision: 0 });
      await db.page.create({
        data: {
          id: `child-${org}`,
          parentId: id,
          organizationId: org,
          createdById: USER,
          title: 'C',
        },
      });
      const get = async (path: string) =>
        (
          await app.inject({
            url: `/api/v1/organizations/${org}/pages/${path}`,
            cookies: { session_token: token },
          })
        ).json().data;

      expect((await get(id)).page.contentRevision).toBe(1);
      expect((await get(`child-${org}/ancestors`)).ancestors[0].contentRevision).toBe(1);
    });

    it('counts the purge of a sealed body as a change of it', async () => {
      const { purgeEncryptedData } =
        await import('../../src/modules/encryption/encryption.service.js');
      await setBody(Buffer.from(`\x01${'ciphertext'.repeat(4)}`).toString('base64'));
      const { isEncrypted } = await db.organization.findUniqueOrThrow({ where: { id: org } });
      await db.organization.update({
        where: { id: org },
        data: { isEncrypted: false, encryptionDisabledAt: new Date(0) },
      });

      await purgeEncryptedData(org);
      await db.organization.update({ where: { id: org }, data: { isEncrypted } });

      expect(await stored()).toMatchObject({ htmlContent: null, contentRevision: 1 });
    });
  });
});
