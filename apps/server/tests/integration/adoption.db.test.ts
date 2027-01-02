/**
 * Live adoption on PostgreSQL (LD-33.2): the content-state, adoption and needs-choice
 * routes. Skipped unless ADOPTION_TEST_DATABASE_URL names a test database. It works in
 * its own schema with a test prefix and drops only that.
 *
 *   ADOPTION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test adoption.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.ADOPTION_TEST_DATABASE_URL;
const PREFIX = 't33_';
const SCHEMA = `${PREFIX}adoption_${process.pid}`;
const WRITER = 'u-writer';
const VIEWER = 'u-viewer';
const OUTSIDER = 'u-outsider';
const MAX_BYTES = 6000;
const PAGE = 'page-a';

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const sealedForm = (text: string) => Buffer.from(`\x01${text}`.padEnd(40, '.')).toString('base64');

/** A Yjs state with a body of paragraphs, and entries in the annotation map. */
function makeState(paragraphs: string[], annotations: Record<string, string> = {}): Uint8Array {
  const doc = new Y.Doc();
  const body = doc.getXmlFragment('default');
  for (const text of paragraphs) {
    const paragraph = new Y.XmlElement('paragraph');
    const run = new Y.XmlText();
    run.insert(0, text);
    paragraph.insert(0, [run]);
    body.insert(body.length, [paragraph]);
  }
  const map = doc.getMap('annotations');
  for (const [key, value] of Object.entries(annotations)) map.set(key, value);
  return Y.encodeStateAsUpdate(doc);
}

describe.skipIf(!databaseUrl)('live adoption on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let config: { LIVE_ADOPTION_ENABLED: boolean };
  let encryptYjsState: (state: Buffer, orgId: string) => Buffer;
  let decryptYjsState: (state: Buffer, orgId: string) => Buffer;
  const tokens: Record<string, string> = {};
  let org = 'plain';
  let keyCount = 0;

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
    vi.stubEnv('ADOPTION_MAX_BYTES', String(MAX_BYTES));
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    ({ env: config } = await import('../../src/config/index.js'));
    ({ encryptYjsState, decryptYjsState } =
      await import('../../src/modules/collaboration/yjs-encrypt.js'));
    app = await buildApp();
    await app.ready();

    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();
    // A failure inside the transaction: a page titled "Fail" cannot become SYNCED
    await sql.query(`
      CREATE FUNCTION "${SCHEMA}".refuse_fail() RETURNS trigger AS $$
      BEGIN
        IF NEW."syncState" = 'SYNCED' AND NEW."title" = 'Fail' THEN
          RAISE EXCEPTION 'forced failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_fail BEFORE UPDATE ON "${SCHEMA}"."Page"
        FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse_fail();`);

    for (const id of [WRITER, VIEWER, OUTSIDER]) {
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
    await sql?.end();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  });

  const send = (
    method: 'GET' | 'POST',
    path: string,
    payload?: object,
    { user = WRITER, key }: { user?: string; key?: string | null } = {}
  ) =>
    app.inject({
      method,
      url: `/api/v1/organizations/${org}/pages/${path}`,
      cookies: { session_token: tokens[user]!, csrf_token: 'csrf' },
      headers: {
        'x-csrf-token': 'csrf',
        ...(key !== null &&
          method === 'POST' && { 'idempotency-key': key ?? `key-${++keyCount}-aaaa` }),
      },
      ...(payload && { payload }),
    });

  const page = () => db.page.findUniqueOrThrow({ where: { id: PAGE } });
  const backups = () => db.pageContentBackup.findMany({ where: { pageId: PAGE } });
  async function columns() {
    const { rows } = await sql.query(
      `SELECT "contentRevision", "syncState", "yjsLineage", "title", "plainContent",
         md5(coalesce("htmlContent", 'NULL')) AS html,
         md5(coalesce(encode("yjsState", 'hex'), 'NULL')) AS state
       FROM "${SCHEMA}"."Page" WHERE id = $1`,
      [PAGE]
    );
    return rows[0];
  }

  const storedState = (state: Uint8Array) =>
    org === 'sealed' ? encryptYjsState(Buffer.from(state), org) : Buffer.from(state);
  const html = (text: string) => (org === 'sealed' ? sealedForm(text) : `<p>${text}</p>`);

  async function makePage(data: Record<string, unknown> = {}) {
    await db.pageContentBackup.deleteMany();
    await db.idempotencyKey.deleteMany();
    await db.page.deleteMany();
    await db.page.create({
      data: {
        id: PAGE,
        organizationId: org,
        createdById: WRITER,
        title: 'Plan',
        contentRevision: 4,
        ...data,
      },
    });
  }

  /** The request that the browser would make for the page as it is stored. */
  async function requestFor(outcome: string, yjsState?: Uint8Array) {
    const row = await page();
    const opened = row.yjsState
      ? org === 'sealed'
        ? decryptYjsState(Buffer.from(row.yjsState), org)
        : Buffer.from(row.yjsState)
      : null;
    return {
      expectedRevision: row.contentRevision,
      outcome,
      stateDigest: opened ? sha(opened) : 'none',
      htmlDigest: row.htmlContent === null ? 'none' : sha(row.htmlContent),
      ...(yjsState && { yjsState: Buffer.from(yjsState).toString('base64') }),
    };
  }

  beforeEach(() => {
    config.LIVE_ADOPTION_ENABLED = true;
  });

  describe('with the setting off', () => {
    it.each([
      ['GET', 'content-state'],
      ['POST', 'adoption'],
      ['POST', 'needs-choice'],
    ] as const)('%s %s answers 409 ADOPTION_OFF and changes nothing', async (method, path) => {
      org = 'plain';
      await makePage({ htmlContent: '<p>Saved</p>' });
      config.LIVE_ADOPTION_ENABLED = false;
      const before = await columns();

      const response = await send(method, `${PAGE}/${path}`, {
        expectedRevision: 4,
        outcome: 'EQUAL',
        stateDigest: 'x',
        htmlDigest: 'y',
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('ADOPTION_OFF');
      expect(await columns()).toEqual(before);
      expect(await backups()).toEqual([]);
    });

    it('creates a new page as LEGACY', async () => {
      org = 'plain';
      config.LIVE_ADOPTION_ENABLED = false;

      const response = await send('POST', '', { title: 'Doc' });

      expect(response.statusCode).toBe(201);
      expect(response.json().data.page).toMatchObject({ syncState: 'LEGACY', yjsLineage: null });
    });
  });

  describe('creating a page with the setting on', () => {
    it('makes a document page SYNCED with a lineage, and never a canvas', async () => {
      org = 'plain';
      const document = await send('POST', '', { title: 'Doc' });
      const canvas = await send('POST', '', { title: 'Canvas', type: 'canvas' });

      expect(document.json().data.page).toMatchObject({ syncState: 'SYNCED' });
      expect(document.json().data.page.yjsLineage).toEqual(expect.any(String));
      expect(canvas.json().data.page).toMatchObject({
        type: 'canvas',
        syncState: 'LEGACY',
        yjsLineage: null,
      });
    });
  });

  describe.each([['plain'], ['sealed']])('in the %s workspace', (kind) => {
    beforeEach(() => {
      org = kind;
    });

    describe('content-state', () => {
      it('serves the opened state with digests, not cached, and never for a SYNCED page', async () => {
        const state = makeState(['frozen']);
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(state) });

        const response = await send('GET', `${PAGE}/content-state`);

        expect(response.statusCode, response.body).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.json().data).toMatchObject({
          syncState: 'LEGACY',
          contentRevision: 4,
          yjsState: Buffer.from(state).toString('base64'),
          stateDigest: sha(state),
          htmlDigest: sha(html('Saved')),
        });

        await db.page.update({
          where: { id: PAGE },
          data: { syncState: 'SYNCED', yjsLineage: 'L' },
        });
        const synced = await send('GET', `${PAGE}/content-state`);
        expect(synced.statusCode).toBe(409);
        expect(synced.json().error.code).toBe('PAGE_ALREADY_SYNCED');
      });

      it('is refused for a view-only member and for a non-member', async () => {
        await makePage({ htmlContent: html('Saved') });
        await db.pagePermission.create({
          data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
        });

        expect(
          (await send('GET', `${PAGE}/content-state`, undefined, { user: VIEWER })).statusCode
        ).toBe(403);
        expect(
          (await send('GET', `${PAGE}/content-state`, undefined, { user: OUTSIDER })).statusCode
        ).toBeGreaterThanOrEqual(400);
      });
    });

    describe('adoption', () => {
      it('ONLY_HTML: stores both copies byte for byte, writes the built state, and goes SYNCED', async () => {
        const frozen = makeState([], { 'img-1': 'drawing' });
        const built = makeState(['Saved'], { 'img-1': 'drawing' });
        await makePage({
          htmlContent: html('Saved'),
          plainContent: kind === 'plain' ? 'Saved' : null,
          yjsState: storedState(frozen),
        });
        const old = await page();

        const response = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('ONLY_HTML', built)
        );

        expect(response.statusCode, response.body).toBe(200);
        const after = await page();
        expect(after).toMatchObject({ syncState: 'SYNCED', contentRevision: 5 });
        expect(after.yjsLineage).toBe(response.json().data.yjsLineage);
        expect(after.htmlContent).toBe(old.htmlContent);
        const written = Buffer.from(after.yjsState!);
        expect(kind === 'sealed' ? decryptYjsState(written, org) : written).toEqual(
          Buffer.from(built)
        );
        const rows = await backups();
        expect(rows.map((row) => row.kind).sort()).toEqual(['SERVER_HTML', 'SERVER_YJS']);
        const byKind = Object.fromEntries(rows.map((row) => [row.kind, row]));
        expect(Buffer.from(byKind.SERVER_HTML!.payload).toString('utf8')).toBe(old.htmlContent);
        expect(Buffer.from(byKind.SERVER_YJS!.payload)).toEqual(Buffer.from(old.yjsState!));
        expect(byKind.SERVER_YJS!.payloadFormat).toBe(kind === 'sealed' ? 'YJS_LDYE' : 'YJS_PLAIN');
        expect(byKind.SERVER_HTML!.payloadFormat).toBe(
          kind === 'sealed' ? 'HTML_ENVELOPE' : 'HTML_PLAIN'
        );
        expect(rows.every((row) => row.reason === 'ADOPTION' && row.createdById === WRITER)).toBe(
          true
        );
      });

      it('ONLY_HTML: a frozen state with one empty paragraph is no body', async () => {
        const doc = new Y.Doc();
        doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
        const frozen = Y.encodeStateAsUpdate(doc);
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(frozen) });

        const response = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('ONLY_HTML', makeState(['Saved']))
        );

        expect(response.statusCode, response.body).toBe(200);
      });

      it('ONLY_YJS: keeps the state byte for byte, and makes the search text in a plain workspace', async () => {
        const state = makeState(['Only in the state']);
        await makePage({ htmlContent: null, yjsState: storedState(state) });
        const before = await columns();

        const response = await send('POST', `${PAGE}/adoption`, await requestFor('ONLY_YJS'));

        expect(response.statusCode, response.body).toBe(200);
        const after = await columns();
        expect(after).toMatchObject({
          syncState: 'SYNCED',
          contentRevision: 5,
          state: before.state,
        });
        expect(after.plainContent).toBe(kind === 'plain' ? 'Only in the state' : null);
        expect((await backups()).map((row) => row.kind)).toEqual(['SERVER_YJS']);
      });

      it('EQUAL and BOTH_EMPTY: change the state only', async () => {
        await makePage({ htmlContent: html('Same'), yjsState: storedState(makeState(['Same'])) });
        const equal = await send('POST', `${PAGE}/adoption`, await requestFor('EQUAL'));
        expect(equal.statusCode, equal.body).toBe(200);
        expect(await page()).toMatchObject({ syncState: 'SYNCED', contentRevision: 5 });

        await makePage({ htmlContent: kind === 'plain' ? '<p></p>' : null, yjsState: null });
        const empty = await send('POST', `${PAGE}/adoption`, await requestFor('BOTH_EMPTY'));
        expect(empty.statusCode, empty.body).toBe(200);
        expect(await page()).toMatchObject({ syncState: 'SYNCED', yjsState: null });
      });

      it('also adopts a page that waits for a choice', async () => {
        await makePage({
          syncState: 'NEEDS_CHOICE',
          htmlContent: html('Same'),
          yjsState: storedState(makeState(['Same'])),
        });

        const response = await send('POST', `${PAGE}/adoption`, await requestFor('EQUAL'));

        expect(response.statusCode, response.body).toBe(200);
      });

      it('refuses a stale revision with the page as it is now, and writes nothing', async () => {
        await makePage({ htmlContent: html('Saved') });
        const request = await requestFor('ONLY_HTML', makeState(['Saved']));
        await db.page.update({ where: { id: PAGE }, data: { contentRevision: 9 } });
        const before = await columns();

        const response = await send('POST', `${PAGE}/adoption`, request);

        expect(response.statusCode).toBe(409);
        expect(response.json().error).toMatchObject({
          code: 'CONTENT_CHANGED',
          details: { contentRevision: 9, syncState: 'LEGACY' },
        });
        expect(await columns()).toEqual(before);
        expect(await backups()).toEqual([]);
      });

      it('refuses a copy that changed with no revision change (digest check)', async () => {
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(makeState([])) });
        const request = await requestFor('ONLY_HTML', makeState(['Saved']));
        await db.page.update({
          where: { id: PAGE },
          data: { yjsState: storedState(makeState([], { 'img-9': 'late drawing' })) },
        });
        const before = await columns();

        const response = await send('POST', `${PAGE}/adoption`, request);

        expect(response.statusCode).toBe(409);
        expect(await columns()).toEqual(before);
        expect(await backups()).toEqual([]);
      });

      it.each([
        ['a view-only member', 'viewer', 403],
        ['a non-member', 'outsider', undefined],
      ])('refuses %s', async (_name, who, status) => {
        await makePage({ htmlContent: html('Saved') });
        await db.pagePermission.create({
          data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
        });
        const before = await columns();
        const user = who === 'viewer' ? VIEWER : OUTSIDER;

        const response = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('ONLY_HTML', makeState(['Saved'])),
          { user }
        );

        if (status) expect(response.statusCode).toBe(status);
        else expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expect(await columns()).toEqual(before);
        expect(await backups()).toEqual([]);
      });

      it('treats a canvas that is stored as a document as a canvas: its elements are the work', async () => {
        const doc = new Y.Doc();
        doc.getMap('canvas-elements').set('e1', 'box');
        const canvasState = Y.encodeStateAsUpdate(doc);
        await makePage({
          type: 'document',
          htmlContent: kind === 'plain' ? '<p></p>' : null,
          yjsState: storedState(canvasState),
        });
        const before = await columns();

        // The state is served (the canvas is adopted on its own path, see phase-35.db)
        const state = await send('GET', `${PAGE}/content-state`);
        expect(state.statusCode).toBe(200);
        // The outcomes of a document are refused, and a canvas is never put to a choice
        const adopt = await send('POST', `${PAGE}/adoption`, await requestFor('BOTH_EMPTY'));
        expect(adopt.statusCode).toBe(422);
        expect(adopt.json().error.code).toBe('ADOPTION_REFUSED');
        const choice = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('ONLY_HTML', makeState(['x']))
        );
        expect(choice.statusCode).toBe(409);
        expect(choice.json().error.code).toBe('PAGE_NOT_ADOPTABLE');
        expect(await columns()).toEqual(before);
        expect(await backups()).toEqual([]);
        const asked = await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 });
        expect(asked.statusCode).toBe(409);
        expect((await page()).syncState).toBe('LEGACY');
      });

      it('refuses a trashed page, a canvas and a SYNCED page, and writes nothing', async () => {
        for (const [data, code] of [
          [{ trashedAt: new Date() }, 'PAGE_IN_TRASH'],
          [{ type: 'canvas' }, 'PAGE_NOT_ADOPTABLE'],
          [{ syncState: 'SYNCED', yjsLineage: 'L1' }, 'CONTENT_CHANGED'],
        ] as const) {
          await makePage({ htmlContent: html('Saved'), ...data });
          const before = await columns();
          const response = await send(
            'POST',
            `${PAGE}/adoption`,
            await requestFor('ONLY_HTML', makeState(['Saved']))
          );
          expect(response.json().error.code).toBe(code);
          expect(response.statusCode).toBeGreaterThanOrEqual(400);
          expect(await columns()).toEqual(before);
          expect(await backups()).toEqual([]);
        }
      });

      it('refuses state that is garbage, or lost an annotation, or has no body', async () => {
        await makePage({
          htmlContent: html('Saved'),
          yjsState: storedState(makeState([], { 'img-1': 'drawing' })),
        });
        const before = await columns();
        const cases: Uint8Array[] = [
          new Uint8Array([1, 2, 3, 4, 5]),
          makeState(['Saved']), // the drawing is gone
          makeState([], { 'img-1': 'drawing' }), // no body
        ];
        for (const state of cases) {
          const response = await send(
            'POST',
            `${PAGE}/adoption`,
            await requestFor('ONLY_HTML', state)
          );
          expect(response.statusCode).toBe(422);
          expect(response.json().error.code).toBe('ADOPTION_REFUSED');
        }
        expect(await columns()).toEqual(before);
        expect(await backups()).toEqual([]);
      });

      it('refuses an outcome that the stored copies do not back, and bytes where none belong', async () => {
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(makeState(['Other'])) });
        const before = await columns();
        for (const outcome of ['ONLY_HTML', 'ONLY_YJS', 'BOTH_EMPTY']) {
          const response = await send(
            'POST',
            `${PAGE}/adoption`,
            await requestFor(outcome, outcome === 'ONLY_HTML' ? makeState(['Saved']) : undefined)
          );
          expect(response.statusCode, outcome).toBe(422);
        }
        const bytes = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('EQUAL', makeState(['x']))
        );
        expect(bytes.statusCode).toBe(422);
        expect(await columns()).toEqual(before);
      });

      it('CHOICE: stores both copies as CHOICE backups, writes the chosen state and text, and goes SYNCED', async () => {
        const frozen = makeState(['Older body'], { 'img-1': 'drawing' });
        const chosen = makeState(['Chosen body'], { 'img-1': 'drawing' });
        await makePage({
          syncState: 'NEEDS_CHOICE',
          htmlContent: html('Saved text'),
          yjsState: storedState(frozen),
        });
        const old = await page();
        const chosenHtml = html('Chosen body');

        const response = await send('POST', `${PAGE}/adoption`, {
          ...(await requestFor('CHOICE', chosen)),
          htmlContent: chosenHtml,
        });

        expect(response.statusCode, response.body).toBe(200);
        const after = await page();
        expect(after).toMatchObject({
          syncState: 'SYNCED',
          contentRevision: 5,
          htmlContent: chosenHtml,
          htmlFromYjs: true,
        });
        if (kind === 'plain') expect(after.plainContent).toContain('Chosen body');
        const written = Buffer.from(after.yjsState!);
        expect(kind === 'sealed' ? decryptYjsState(written, org) : written).toEqual(
          Buffer.from(chosen)
        );
        const rows = await backups();
        expect(rows.map((row) => row.kind).sort()).toEqual(['SERVER_HTML', 'SERVER_YJS']);
        expect(rows.every((row) => row.reason === 'CHOICE' && row.createdById === WRITER)).toBe(
          true
        );
        const byKind = Object.fromEntries(rows.map((row) => [row.kind, row]));
        expect(Buffer.from(byKind.SERVER_HTML!.payload).toString('utf8')).toBe(old.htmlContent);
        expect(Buffer.from(byKind.SERVER_YJS!.payload)).toEqual(Buffer.from(old.yjsState!));
      });

      it('CHOICE: names the key of its text, and is refused with another one', async () => {
        await db.organization.update({ where: { id: org }, data: { keyEpoch: 2 } });
        try {
          await makePage({
            syncState: 'NEEDS_CHOICE',
            htmlContent: html('Saved text'),
            yjsState: storedState(makeState(['Older body'])),
          });
          const before = await columns();
          const request = {
            ...(await requestFor('CHOICE', makeState(['Chosen']))),
            htmlContent: html('Chosen'),
          };
          if (kind === 'sealed') {
            for (const keyEpoch of [undefined, 1, 3]) {
              const refused = await send('POST', `${PAGE}/adoption`, { ...request, keyEpoch });
              expect(refused.statusCode).toBe(409);
              expect(refused.json().error).toMatchObject({
                code: 'KEY_EPOCH_OUTDATED',
                details: { keyEpoch: 2 },
              });
            }
            expect(await columns()).toEqual(before);
            expect(await backups()).toEqual([]);
          }
          const sent = kind === 'sealed' ? { ...request, keyEpoch: 2 } : request;
          expect((await send('POST', `${PAGE}/adoption`, sent)).statusCode).toBe(200);
          expect((await page()).htmlKeyEpoch).toBe(kind === 'sealed' ? 2 : 1);
        } finally {
          await db.organization.update({ where: { id: org }, data: { keyEpoch: 1 } });
        }
      });

      it('CHOICE: a second member who chooses at the same time gets the page as it is now', async () => {
        await makePage({
          syncState: 'NEEDS_CHOICE',
          htmlContent: html('Saved text'),
          yjsState: storedState(makeState(['Older body'])),
        });
        const request = {
          ...(await requestFor('CHOICE', makeState(['A']))),
          htmlContent: html('A'),
        };
        const other = {
          ...(await requestFor('CHOICE', makeState(['B']))),
          htmlContent: html('B'),
        };
        expect((await send('POST', `${PAGE}/adoption`, request)).statusCode).toBe(200);
        const late = await send('POST', `${PAGE}/adoption`, other);
        expect(late.statusCode).toBe(409);
        expect((await backups()).length).toBe(2);
      });

      it('CHOICE: refuses what must never be written, and changes nothing', async () => {
        await makePage({
          syncState: 'NEEDS_CHOICE',
          htmlContent: html('Saved text'),
          yjsState: storedState(makeState(['Older body'], { 'img-1': 'drawing' })),
        });
        const before = await columns();
        const good = makeState(['Chosen'], { 'img-1': 'drawing' });
        const wrongForm = kind === 'sealed' ? '<p>Chosen</p>' : sealedForm('Chosen');
        const cases: [string, object][] = [
          ['no text with the choice', await requestFor('CHOICE', good)],
          [
            'a state that lost an annotation',
            { ...(await requestFor('CHOICE', makeState(['Chosen']))), htmlContent: html('Chosen') },
          ],
          [
            'a state with no body',
            {
              ...(await requestFor('CHOICE', makeState([], { 'img-1': 'drawing' }))),
              htmlContent: html('x'),
            },
          ],
          ['no state with the choice', { ...(await requestFor('CHOICE')), htmlContent: html('x') }],
          [
            'text in the other form',
            { ...(await requestFor('CHOICE', good)), htmlContent: wrongForm },
          ],
          [
            'text with another outcome',
            { ...(await requestFor('EQUAL')), htmlContent: html('Chosen') },
          ],
        ];
        for (const [name, payload] of cases) {
          const response = await send('POST', `${PAGE}/adoption`, payload);
          expect(response.statusCode, name).toBe(422);
        }
        expect(await columns()).toEqual(before);
        expect(await backups()).toHaveLength(0);
      });

      it('CHOICE: refuses text over the size limit as too large, even when its JSON form is large', async () => {
        await makePage({
          syncState: 'NEEDS_CHOICE',
          htmlContent: html('Saved text'),
          yjsState: storedState(makeState(['Older body'])),
        });
        const before = await columns();
        // Each control character is six bytes once the body is JSON
        const text = '\u0001'.repeat(MAX_BYTES + 500);
        const response = await send('POST', `${PAGE}/adoption`, {
          ...(await requestFor('CHOICE', makeState(['x']))),
          htmlContent: text,
        });
        expect(response.statusCode).toBe(413);
        expect(response.json().error.code).toBe('ADOPTION_TOO_LARGE');
        expect(await columns()).toEqual(before);
      });

      it('CHOICE: is refused for a page with one copy only, and for a view-only member', async () => {
        await makePage({ htmlContent: html('Saved text') });
        const only = await send('POST', `${PAGE}/adoption`, {
          ...(await requestFor('CHOICE', makeState(['x']))),
          htmlContent: html('x'),
        });
        expect(only.statusCode).toBe(422);

        await makePage({
          syncState: 'NEEDS_CHOICE',
          htmlContent: html('Saved text'),
          yjsState: storedState(makeState(['Older body'])),
        });
        await db.pagePermission.create({
          data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
        });
        const viewer = await send(
          'POST',
          `${PAGE}/adoption`,
          { ...(await requestFor('CHOICE', makeState(['x']))), htmlContent: html('x') },
          { user: VIEWER }
        );
        expect(viewer.statusCode).toBe(403);
        expect(await backups()).toHaveLength(0);
      });

      it('refuses an oversize state', async () => {
        await makePage({ htmlContent: html('Saved') });
        const big = makeState([`${'word '.repeat(2000)}`]);
        const response = await send('POST', `${PAGE}/adoption`, await requestFor('ONLY_HTML', big));
        expect(response.statusCode).toBe(413);
        expect((await page()).syncState).toBe('LEGACY');
      });

      it('reads no large body from a client that is not signed in', async () => {
        const response = await app.inject({
          method: 'POST',
          url: `/api/v1/organizations/${org}/pages/${PAGE}/adoption`,
          cookies: { csrf_token: 'csrf' },
          headers: {
            'x-csrf-token': 'csrf',
            'content-type': 'application/json',
            'idempotency-key': 'anon-key-12345',
          },
          payload: JSON.stringify({ filler: 'x'.repeat(Math.ceil((MAX_BYTES * 4) / 3) + 20000) }),
        });
        expect(response.statusCode).toBe(401);
      });

      it('answers a repeat with the same key by the first answer, and stores each copy once', async () => {
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(makeState([])) });
        const request = await requestFor('ONLY_HTML', makeState(['Saved']));

        const first = await send('POST', `${PAGE}/adoption`, request, { key: 'same-key-12345' });
        const second = await send('POST', `${PAGE}/adoption`, request, { key: 'same-key-12345' });

        expect(first.statusCode).toBe(200);
        expect(second.statusCode).toBe(200);
        expect(second.json().data).toEqual(first.json().data);
        expect(await page()).toMatchObject({ contentRevision: 5 });
        expect(await backups()).toHaveLength(2);

        const other = await send(
          'POST',
          `${PAGE}/adoption`,
          { ...request, outcome: 'EQUAL', yjsState: undefined },
          { key: 'same-key-12345' }
        );
        expect(other.statusCode).toBe(422);
        expect(other.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      });

      it('needs an Idempotency-Key', async () => {
        await makePage({ htmlContent: html('Saved') });
        const missing = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('ONLY_HTML', makeState(['Saved'])),
          { key: null }
        );
        const bad = await send(
          'POST',
          `${PAGE}/adoption`,
          await requestFor('ONLY_HTML', makeState(['Saved'])),
          { key: 'x' }
        );
        expect(missing.statusCode).toBe(400);
        expect(bad.statusCode).toBe(400);
        expect((await page()).syncState).toBe('LEGACY');
      });

      it('lets one of two requests at the same time win, and stores the copies once', async () => {
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(makeState([])) });
        const request = await requestFor('ONLY_HTML', makeState(['Saved']));

        const [a, b] = await Promise.all([
          send('POST', `${PAGE}/adoption`, request),
          send('POST', `${PAGE}/adoption`, request),
        ]);

        expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
        expect(await page()).toMatchObject({ syncState: 'SYNCED', contentRevision: 5 });
        expect(await backups()).toHaveLength(2);
      });

      it('leaves page, copies and key untouched when the transaction fails, and may be retried', async () => {
        await makePage({
          title: 'Fail',
          htmlContent: html('Saved'),
          yjsState: storedState(makeState([])),
        });
        const request = await requestFor('ONLY_HTML', makeState(['Saved']));
        const before = await columns();

        const failed = await send('POST', `${PAGE}/adoption`, request, { key: 'retry-key-1234' });

        expect(failed.statusCode).toBe(500);
        expect(await columns()).toEqual(before);
        expect(await backups()).toEqual([]);

        await db.page.update({ where: { id: PAGE }, data: { title: 'Plan' } });
        const retried = await send('POST', `${PAGE}/adoption`, request, { key: 'retry-key-1234' });
        expect(retried.statusCode, retried.body).toBe(200);
      });

      it('changes the ETag of the page, so that a client with the old page fetches it again', async () => {
        await makePage({ htmlContent: html('Same'), yjsState: storedState(makeState(['Same'])) });
        const before = await send('GET', PAGE);
        const etag = before.headers.etag as string;

        await send('POST', `${PAGE}/adoption`, await requestFor('EQUAL'));
        const conditional = await app.inject({
          method: 'GET',
          url: `/api/v1/organizations/${org}/pages/${PAGE}`,
          cookies: { session_token: tokens[WRITER]!, csrf_token: 'csrf' },
          headers: { 'if-none-match': etag },
        });

        expect(conditional.statusCode).toBe(200);
        expect(conditional.json().data.page.syncState).toBe('SYNCED');
      });
    });

    describe('needs-choice', () => {
      it('moves LEGACY to NEEDS_CHOICE with no content change and no new revision, and is idempotent', async () => {
        await makePage({ htmlContent: html('Saved'), yjsState: storedState(makeState(['Other'])) });
        const before = await columns();

        const first = await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 });
        const again = await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 });

        expect(first.statusCode, first.body).toBe(200);
        expect(again.statusCode).toBe(200);
        expect(await columns()).toEqual({ ...before, syncState: 'NEEDS_CHOICE' });
        expect(await backups()).toEqual([]);
      });

      it('refuses a stale revision, a SYNCED page, a canvas and a view-only member', async () => {
        await makePage({ htmlContent: html('Saved') });
        const stale = await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 1 });
        expect(stale.statusCode).toBe(409);
        expect((await page()).syncState).toBe('LEGACY');

        await db.pagePermission.create({
          data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
        });
        expect(
          (await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 }, { user: VIEWER }))
            .statusCode
        ).toBe(403);

        await db.page.update({ where: { id: PAGE }, data: { type: 'canvas' } });
        expect(
          (await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 })).statusCode
        ).toBe(409);
        await db.page.update({
          where: { id: PAGE },
          data: { type: 'document', syncState: 'SYNCED', yjsLineage: 'L' },
        });
        expect(
          (await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 })).statusCode
        ).toBe(409);
        expect((await page()).syncState).toBe('SYNCED');
      });
    });
  });
});
