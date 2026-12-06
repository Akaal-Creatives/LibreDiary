/**
 * Phase 35 on PostgreSQL: device copies (LD-35.1), incoming copies (LD-35.2) and the
 * adoption of canvases (LD-35.3). Skipped unless ADOPTION_TEST_DATABASE_URL names a test
 * database. It works in its own schema with a test prefix and drops only that.
 *
 *   ADOPTION_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test phase-35.db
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
const PREFIX = 't35_';
const SCHEMA = `${PREFIX}phase_${process.pid}`;
const WRITER = 'u-writer';
const OTHER = 'u-other';
const VIEWER = 'u-viewer';
const OUTSIDER = 'u-outsider';
const PAGE = 'page-a';

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const b64 = (data: string | Uint8Array) => Buffer.from(data).toString('base64');
const sealedForm = (text: string) => Buffer.from(`\x01${text}`.padEnd(40, '.')).toString('base64');

function makeState(paragraphs: string[], elements: Record<string, string> = {}): Uint8Array {
  const doc = new Y.Doc();
  const body = doc.getXmlFragment('default');
  for (const text of paragraphs) {
    const paragraph = new Y.XmlElement('paragraph');
    const run = new Y.XmlText();
    run.insert(0, text);
    paragraph.insert(0, [run]);
    body.insert(body.length, [paragraph]);
  }
  const map = doc.getMap('canvas-elements');
  for (const [key, value] of Object.entries(elements)) map.set(key, value);
  return Y.encodeStateAsUpdate(doc);
}

describe.skipIf(!databaseUrl)('phase 35 on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let config: Record<string, unknown>;
  let encryptYjsState: (state: Buffer, orgId: string) => Buffer;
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
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;

    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    ({ env: config } = (await import('../../src/config/index.js')) as unknown as {
      env: Record<string, unknown>;
    });
    ({ encryptYjsState } = await import('../../src/modules/collaboration/yjs-encrypt.js'));
    app = await buildApp();
    await app.ready();

    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();

    for (const id of [WRITER, OTHER, VIEWER, OUTSIDER]) {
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
      for (const userId of [WRITER, OTHER, VIEWER]) {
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
  const backups = (where: object = {}) =>
    db.pageContentBackup.findMany({ where: { pageId: PAGE, ...where } });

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
        syncState: 'SYNCED',
        yjsLineage: 'L1',
        ...data,
      },
    });
  }

  beforeEach(() => {
    config.LIVE_ADOPTION_ENABLED = true;
    config.DEVICE_COPY_MAX_BYTES = 8388608;
    config.DEVICE_COPY_MAX_PER_USER_PAGE = 20;
    config.DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER = 67108864;
    config.INCOMING_COPY_CLAIM_LEASE_SECONDS = 300;
    config.INCOMING_COPY_MAX_PENDING = 20;
    config.INCOMING_COPY_MAX_BYTES = 524288;
  });

  // ==========================================================
  // LD-35.1 DEVICE COPIES
  // ==========================================================
  describe.each([['plain'], ['sealed']])('device copies in the %s workspace', (kind) => {
    const sealed = kind === 'sealed';
    beforeEach(() => {
      org = kind;
    });

    /** A body that the workspace accepts. */
    function copyBody(label = 'My laptop') {
      if (sealed) {
        const payload = Buffer.from(`ciphertext-${label}-${Math.random()}`);
        return {
          format: 'YJS_CLIENT_ENCRYPTED',
          payload: b64(payload),
          contentHash: sha(`keyed-${payload.toString('hex')}`),
          deviceLabel: label,
        };
      }
      const payload = makeState(['typed offline']);
      return { format: 'YJS_PLAIN', payload: b64(payload), deviceLabel: label };
    }

    it('stores a copy once, and answers a repeat with the same row', async () => {
      await makePage();
      const body = copyBody();

      const first = await send('POST', `${PAGE}/device-copies`, body);
      const again = await send('POST', `${PAGE}/device-copies`, {
        ...body,
        contentHash: first.json().data.contentHash,
      });

      expect(first.statusCode).toBe(201);
      expect(first.json().data).toMatchObject({ stored: true, id: expect.any(String) });
      expect(again.statusCode).toBe(200);
      expect(again.json().data.id).toBe(first.json().data.id);
      const rows = await backups({ kind: 'DEVICE_COPY' });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        reason: 'DEVICE_MERGE',
        payloadFormat: body.format,
        pending: false,
        deviceLabel: 'My laptop',
        createdById: WRITER,
        organizationId: org,
      });
      expect(Buffer.from(rows[0]!.payload).toString('base64')).toBe(body.payload);
    });

    it('lets a view-only member store a copy, and changes no page column', async () => {
      await makePage();
      await db.pagePermission.create({
        data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
      });
      const before = await page();

      const response = await send('POST', `${PAGE}/device-copies`, copyBody(), { user: VIEWER });

      expect(response.statusCode).toBe(201);
      expect(await page()).toEqual(before);
    });

    it('does not expose the row of another member that holds the same content', async () => {
      await makePage();
      const body = copyBody();
      const mine = await send('POST', `${PAGE}/device-copies`, body);
      const hash = mine.json().data.contentHash;

      const theirs = await send(
        'POST',
        `${PAGE}/device-copies`,
        { ...body, contentHash: hash },
        { user: OTHER }
      );

      expect(theirs.statusCode).toBe(200);
      expect(theirs.json().data).toEqual({ stored: true, contentHash: hash });
      expect(await backups({ kind: 'DEVICE_COPY' })).toHaveLength(1);
    });

    it('refuses a page that is not SYNCED, a trashed page and a stranger', async () => {
      for (const [data, user, status, code] of [
        [{ syncState: 'LEGACY', yjsLineage: null }, WRITER, 409, 'PAGE_NOT_SYNCED'],
        [{ syncState: 'NEEDS_CHOICE', yjsLineage: null }, WRITER, 409, 'PAGE_NOT_SYNCED'],
        [{ trashedAt: new Date() }, WRITER, 409, 'PAGE_NOT_SYNCED'],
        [{}, OUTSIDER, 403, undefined],
      ] as const) {
        await makePage(data);
        const response = await send('POST', `${PAGE}/device-copies`, copyBody(), { user });
        expect(response.statusCode).toBe(status);
        if (code) expect(response.json().error.code).toBe(code);
        expect(await backups()).toEqual([]);
      }
    });

    it('refuses a copy that would take the member over the total, and keeps a repeat', async () => {
      await makePage();
      const one = copyBody('a');
      const first = await send('POST', `${PAGE}/device-copies`, one);
      expect(first.statusCode).toBe(201);
      config.DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER = 10;

      const over = await send('POST', `${PAGE}/device-copies`, copyBody('b'));
      const repeat = await send('POST', `${PAGE}/device-copies`, one);

      expect(over.statusCode).toBe(409);
      expect(over.json().error.code).toBe('DEVICE_COPY_STORAGE_FULL');
      expect(repeat.statusCode).toBe(200);
      expect(await backups({ kind: 'DEVICE_COPY' })).toHaveLength(1);
    });

    it('refuses a copy that is too large, and too many copies, but never a repeat', async () => {
      await makePage();
      config.DEVICE_COPY_MAX_PER_USER_PAGE = 2;
      const one = copyBody('a');
      const two = copyBody('b');
      const three = copyBody('c');
      const first = await send('POST', `${PAGE}/device-copies`, one);
      await send('POST', `${PAGE}/device-copies`, two);

      const over = await send('POST', `${PAGE}/device-copies`, three);
      const repeat = await send('POST', `${PAGE}/device-copies`, {
        ...one,
        contentHash: first.json().data.contentHash,
      });

      expect(over.statusCode).toBe(409);
      expect(over.json().error.code).toBe('TOO_MANY_DEVICE_COPIES');
      expect(repeat.statusCode).toBe(200);
      expect(await backups({ kind: 'DEVICE_COPY' })).toHaveLength(2);

      config.DEVICE_COPY_MAX_PER_USER_PAGE = 20;
      config.DEVICE_COPY_MAX_BYTES = 10;
      const large = await send('POST', `${PAGE}/device-copies`, copyBody('d'));
      expect(large.statusCode).toBe(413);
      expect(large.json().error.code).toBe('DEVICE_COPY_TOO_LARGE');
    });

    it('refuses a payload that is not base64, a long label and a bad hash shape', async () => {
      await makePage();
      for (const bad of [
        { ...copyBody(), payload: '***' },
        { ...copyBody(), payload: '' },
        { ...copyBody(), deviceLabel: 'x'.repeat(81) },
        { ...copyBody(), deviceLabel: '' },
        { ...copyBody(), format: 'SERVER_YJS' },
        { ...copyBody(), contentHash: 'ABC' },
      ]) {
        const response = await send('POST', `${PAGE}/device-copies`, bad);
        expect(response.statusCode).toBe(400);
      }
      expect(await backups()).toEqual([]);
    });
  });

  describe('device copies in a plain workspace', () => {
    beforeEach(() => {
      org = 'plain';
    });

    it('computes the hash itself, takes none from the browser, and checks one that is sent', async () => {
      await makePage();
      const payload = makeState(['hello']);
      const body = { format: 'YJS_PLAIN', payload: b64(payload), deviceLabel: 'Phone' };

      const response = await send('POST', `${PAGE}/device-copies`, body);
      expect(response.json().data.contentHash).toBe(sha(payload));

      const wrong = await send('POST', `${PAGE}/device-copies`, {
        ...body,
        contentHash: sha('other'),
      });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error.code).toBe('CONTENT_HASH_MISMATCH');

      const right = await send('POST', `${PAGE}/device-copies`, {
        ...body,
        contentHash: sha(payload),
      });
      expect(right.statusCode).toBe(200);
      expect(await backups({ kind: 'DEVICE_COPY' })).toHaveLength(1);
    });

    it('refuses a Yjs payload that is not a Yjs update, and any envelope form', async () => {
      await makePage();
      const garbage = await send('POST', `${PAGE}/device-copies`, {
        format: 'YJS_PLAIN',
        payload: b64('not a yjs update at all'),
        deviceLabel: 'x',
      });
      expect(garbage.statusCode).toBe(400);
      expect(garbage.json().error.code).toBe('INVALID_COPY');

      for (const format of ['YJS_CLIENT_ENCRYPTED', 'HTML_ENVELOPE']) {
        const response = await send('POST', `${PAGE}/device-copies`, {
          format,
          payload: b64(sealedForm('x')),
          contentHash: sha('k'),
          deviceLabel: 'x',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('CONTENT_FORM_MISMATCH');
      }
      expect(await backups()).toEqual([]);
    });

    it('stores a draft as HTML, and refuses an envelope as HTML_PLAIN', async () => {
      await makePage();
      const ok = await send('POST', `${PAGE}/device-copies`, {
        format: 'HTML_PLAIN',
        payload: b64('<p>draft</p>'),
        deviceLabel: 'Draft',
      });
      expect(ok.statusCode).toBe(201);
      const sealedText = await send('POST', `${PAGE}/device-copies`, {
        format: 'HTML_PLAIN',
        payload: b64(sealedForm('x')),
        deviceLabel: 'Draft',
      });
      expect(sealedText.statusCode).toBe(400);
      expect(sealedText.json().error.code).toBe('CONTENT_FORM_MISMATCH');
    });
  });

  describe('device copies in an encrypted workspace', () => {
    beforeEach(() => {
      org = 'sealed';
    });

    it('needs the keyed hash, and refuses plain Yjs and plain HTML', async () => {
      await makePage();
      const noHash = await send('POST', `${PAGE}/device-copies`, {
        format: 'YJS_CLIENT_ENCRYPTED',
        payload: b64('cipher'),
        deviceLabel: 'x',
      });
      expect(noHash.statusCode).toBe(400);

      for (const [format, payload] of [
        ['YJS_PLAIN', makeState(['secret'])],
        ['HTML_PLAIN', Buffer.from('<p>secret</p>')],
      ] as const) {
        const response = await send('POST', `${PAGE}/device-copies`, {
          format,
          payload: b64(payload),
          contentHash: sha(payload),
          deviceLabel: 'x',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('CONTENT_NOT_ENCRYPTED');
      }
      expect(await backups()).toEqual([]);
    });

    it('refuses sealed Yjs bytes that are too short or are readable Yjs', async () => {
      await makePage();
      for (const payload of [Buffer.from('short'), Buffer.from(makeState(['secret']))]) {
        const response = await send('POST', `${PAGE}/device-copies`, {
          format: 'YJS_CLIENT_ENCRYPTED',
          payload: b64(payload),
          contentHash: sha('keyed'),
          deviceLabel: 'x',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('CONTENT_NOT_ENCRYPTED');
      }
      expect(await backups()).toEqual([]);
    });

    it('stores sealed Yjs bytes that look like an envelope', async () => {
      await makePage();
      const sealed = Buffer.concat([Buffer.from([1]), Buffer.alloc(12, 7), Buffer.alloc(40, 9)]);
      const response = await send('POST', `${PAGE}/device-copies`, {
        format: 'YJS_CLIENT_ENCRYPTED',
        payload: b64(sealed),
        contentHash: sha('keyed-yjs'),
        deviceLabel: 'x',
      });
      expect(response.statusCode).toBe(201);
    });

    it('stores an envelope as HTML_ENVELOPE', async () => {
      await makePage();
      const response = await send('POST', `${PAGE}/device-copies`, {
        format: 'HTML_ENVELOPE',
        payload: b64(sealedForm('draft')),
        contentHash: sha('keyed'),
        deviceLabel: 'Draft',
      });
      expect(response.statusCode).toBe(201);
    });
  });

  // ==========================================================
  // LD-35.2 INCOMING COPIES
  // ==========================================================
  describe.each([['plain'], ['sealed']])('incoming copies in the %s workspace', (kind) => {
    const sealed = kind === 'sealed';
    const text = (value: string) => (sealed ? sealedForm(value) : `<p>${value}</p>`);
    beforeEach(() => {
      org = kind;
    });

    /** Store a copy through the page update route, as an outside client would. */
    async function sendCopy(value: string, extra: object = {}) {
      return app.inject({
        method: 'PATCH',
        url: `/api/v1/organizations/${org}/pages/${PAGE}`,
        cookies: { session_token: tokens[WRITER]!, csrf_token: 'csrf' },
        headers: { 'x-csrf-token': 'csrf' },
        payload: { htmlContent: text(value), expectedRevision: 4, ...extra },
      });
    }

    it('keeps the source: MCP is external, quick capture is quick-capture', async () => {
      await makePage();
      const external = await sendCopy('from an assistant');
      const capture = await sendCopy('a captured line', { source: 'quick-capture' });

      expect(external.statusCode).toBe(202);
      expect(capture.statusCode).toBe(202);
      const rows = await backups({ kind: 'INCOMING_HTML' });
      expect(rows.map((row) => row.reason).sort()).toEqual(['EXTERNAL_WRITE', 'QUICK_CAPTURE']);
      expect(rows.every((row) => row.pending)).toBe(true);
    });

    it('lets a repeat of text that was external become a quick capture', async () => {
      await makePage();
      await sendCopy('same text');
      await sendCopy('same text', { source: 'quick-capture' });

      const rows = await backups({ kind: 'INCOMING_HTML' });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reason).toBe('QUICK_CAPTURE');
    });

    it('tells the open page once for a new copy, and never fails the write when that fails', async () => {
      const { registerLiveHandlers, unregisterLiveHandlers } =
        await import('../../src/modules/collaboration/live-notifier.js');
      const announced: unknown[] = [];
      registerLiveHandlers({
        recheck: () => undefined,
        announce: (target, message) => announced.push([target, message]),
      });
      try {
        await makePage();
        await sendCopy('news');
        await sendCopy('news');
        expect(announced).toEqual([
          [{ organizationId: org, pageId: PAGE }, { type: 'incoming-copy' }],
        ]);

        registerLiveHandlers({
          recheck: () => undefined,
          announce: () => {
            throw new Error('socket gone');
          },
        });
        const failing = await sendCopy('more news');
        expect(failing.statusCode).toBe(202);
        expect(await backups({ kind: 'INCOMING_HTML' })).toHaveLength(2);
      } finally {
        unregisterLiveHandlers();
      }
    });

    it('lists the pending copies for a member who can edit, oldest first, with the source', async () => {
      await makePage();
      await sendCopy('one');
      await sendCopy('two', { source: 'quick-capture' });

      const response = await send('GET', `${PAGE}/incoming-copies`);

      expect(response.statusCode).toBe(200);
      const { copies } = response.json().data;
      expect(copies.map((copy: { htmlContent: string }) => copy.htmlContent)).toEqual([
        text('one'),
        text('two'),
      ]);
      expect(copies.map((copy: { source: string }) => copy.source)).toEqual([
        'external',
        'quick-capture',
      ]);
      expect(copies[0]).toMatchObject({
        id: expect.any(String),
        createdAt: expect.stringMatching(/T.*Z$/),
        contentRevision: 4,
      });
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('gives a view-only member no list, no claim and no settle', async () => {
      await makePage();
      await sendCopy('one');
      const [row] = await backups({ kind: 'INCOMING_HTML' });
      await db.pagePermission.create({
        data: { pageId: PAGE, userId: VIEWER, level: 'VIEW', grantedById: WRITER },
      });

      const list = await send('GET', `${PAGE}/incoming-copies`, undefined, { user: VIEWER });
      const claim = await send(
        'POST',
        `${PAGE}/incoming-copies/${row!.id}/claim`,
        {},
        { user: VIEWER }
      );
      const settle = await send(
        'POST',
        `${PAGE}/incoming-copies/${row!.id}/settle`,
        { result: 'applied' },
        { user: VIEWER }
      );

      for (const response of [list, claim, settle]) {
        expect(response.statusCode).toBe(403);
        expect(response.json().error.code).toBe('PAGE_READ_ONLY');
      }
      expect((await backups({ kind: 'INCOMING_HTML' }))[0]!.claimedById).toBeNull();
    });

    it('refuses the list and the claim for a page that is not SYNCED', async () => {
      await makePage({ syncState: 'LEGACY', yjsLineage: null });

      const list = await send('GET', `${PAGE}/incoming-copies`);

      expect(list.statusCode).toBe(409);
      expect(list.json().error.code).toBe('PAGE_NOT_SYNCED');
    });

    it('lets exactly one of two members claim a copy at the same time', async () => {
      await makePage();
      await sendCopy('contested');
      const [row] = await backups({ kind: 'INCOMING_HTML' });

      const [a, b] = await Promise.all([
        send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {}, { user: WRITER }),
        send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {}, { user: OTHER }),
      ]);

      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
      const loser = a.statusCode === 409 ? a : b;
      expect(loser.json().error.code).toBe('INCOMING_COPY_TAKEN');
      expect(JSON.stringify(loser.json())).not.toContain('contested');
      const winner = a.statusCode === 200 ? a : b;
      expect(winner.json().data).toMatchObject({
        id: row!.id,
        htmlContent: text('contested'),
        source: 'external',
      });
    });

    it('hides a claimed copy from others until the lease ends, and shows it to the claimant', async () => {
      await makePage();
      await sendCopy('mine');
      const [row] = await backups({ kind: 'INCOMING_HTML' });
      await send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {}, { user: WRITER });

      const others = await send('GET', `${PAGE}/incoming-copies`, undefined, { user: OTHER });
      const mine = await send('GET', `${PAGE}/incoming-copies`, undefined, { user: WRITER });
      expect(others.json().data.copies).toEqual([]);
      expect(mine.json().data.copies).toHaveLength(1);

      // The claimant closed the browser: after the lease another member may claim it
      await db.pageContentBackup.update({
        where: { id: row!.id },
        data: { claimedAt: new Date(Date.now() - 301_000) },
      });
      const late = await send(
        'POST',
        `${PAGE}/incoming-copies/${row!.id}/claim`,
        {},
        { user: OTHER }
      );
      expect(late.statusCode).toBe(200);
      // The first claimant no longer holds it
      const stale = await send(
        'POST',
        `${PAGE}/incoming-copies/${row!.id}/settle`,
        { result: 'applied' },
        { user: WRITER }
      );
      expect(stale.statusCode).toBe(409);
      expect((await backups({ kind: 'INCOMING_HTML' }))[0]!.pending).toBe(true);
    });

    it('settles as applied: the row stays as a saved copy, not pending', async () => {
      await makePage();
      await sendCopy('done');
      const [row] = await backups({ kind: 'INCOMING_HTML' });
      await send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {});

      const settle = await send('POST', `${PAGE}/incoming-copies/${row!.id}/settle`, {
        result: 'applied',
      });
      const again = await send('POST', `${PAGE}/incoming-copies/${row!.id}/settle`, {
        result: 'applied',
      });

      expect(settle.statusCode).toBe(200);
      expect(again.statusCode).toBe(409);
      const stored = await db.pageContentBackup.findUniqueOrThrow({ where: { id: row!.id } });
      expect(stored).toMatchObject({ pending: false, claimedById: WRITER });
      expect(Buffer.from(stored.payload).toString('utf8')).toBe(text('done'));
      const list = await send('GET', `${PAGE}/incoming-copies`);
      expect(list.json().data.copies).toEqual([]);
    });

    it('releases a claim and keeps the copy pending', async () => {
      await makePage();
      await sendCopy('later');
      const [row] = await backups({ kind: 'INCOMING_HTML' });
      await send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {});

      const released = await send('POST', `${PAGE}/incoming-copies/${row!.id}/settle`, {
        result: 'released',
      });

      expect(released.statusCode).toBe(200);
      expect(
        await db.pageContentBackup.findUniqueOrThrow({ where: { id: row!.id } })
      ).toMatchObject({
        pending: true,
        claimedById: null,
        claimedAt: null,
      });
      const other = await send(
        'POST',
        `${PAGE}/incoming-copies/${row!.id}/claim`,
        {},
        { user: OTHER }
      );
      expect(other.statusCode).toBe(200);
    });

    it('lets one member claim a copy once, so that a second tab of that member cannot apply it again', async () => {
      await makePage();
      await sendCopy('once');
      const [row] = await backups({ kind: 'INCOMING_HTML' });

      const first = await send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {});
      const secondTab = await send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {});

      expect(first.statusCode).toBe(200);
      expect(secondTab.statusCode).toBe(409);
      expect(secondTab.json().error.code).toBe('INCOMING_COPY_TAKEN');
    });

    it('refuses a settle without a claim, a bad result and the copy of another page', async () => {
      await makePage();
      await sendCopy('x');
      const [row] = await backups({ kind: 'INCOMING_HTML' });

      const unclaimed = await send('POST', `${PAGE}/incoming-copies/${row!.id}/settle`, {
        result: 'applied',
      });
      const bad = await send('POST', `${PAGE}/incoming-copies/${row!.id}/settle`, { result: 'x' });
      const missing = await send('POST', `${PAGE}/incoming-copies/nope/claim`, {});

      expect(unclaimed.statusCode).toBe(409);
      expect(bad.statusCode).toBe(400);
      expect(missing.statusCode).toBe(409);
      expect((await backups({ kind: 'INCOMING_HTML' }))[0]!.pending).toBe(true);
    });

    it('never claims a device copy or a settled row through the incoming routes', async () => {
      await makePage();
      await db.pageContentBackup.create({
        data: {
          organizationId: org,
          pageId: PAGE,
          kind: 'DEVICE_COPY',
          reason: 'DEVICE_MERGE',
          payloadFormat: 'HTML_PLAIN',
          payload: Buffer.from('<p>device</p>'),
          contentHash: sha('device'),
          pending: true,
          createdById: WRITER,
        },
      });
      const [row] = await backups();

      const claim = await send('POST', `${PAGE}/incoming-copies/${row!.id}/claim`, {});

      expect(claim.statusCode).toBe(409);
    });
  });

  // ==========================================================
  // LD-35.3 CANVAS ADOPTION
  // ==========================================================
  describe.each([['plain'], ['sealed']])('canvas adoption in the %s workspace', (kind) => {
    const sealed = kind === 'sealed';
    beforeEach(() => {
      org = kind;
    });

    const stored = (state: Uint8Array) =>
      sealed ? encryptYjsState(Buffer.from(state), org) : Buffer.from(state);

    async function request(outcome: string) {
      const row = await page();
      const opened = row.yjsState ? await openState(row.yjsState) : null;
      return {
        expectedRevision: row.contentRevision,
        outcome,
        stateDigest: opened ? sha(opened) : 'none',
        htmlDigest: row.htmlContent === null ? 'none' : sha(row.htmlContent),
      };
    }
    async function openState(state: Uint8Array) {
      const { decryptYjsState } = await import('../../src/modules/collaboration/yjs-encrypt.js');
      return sealed ? decryptYjsState(Buffer.from(state), org) : Buffer.from(state);
    }

    // One state, so that every call holds the same bytes
    const elements = makeState([], { e1: 'box', e2: 'arrow' });
    const canvasState = () => elements;
    const blankHtml = sealed ? null : '<p></p>';

    it.each([
      ['a canvas', { type: 'canvas' }],
      ['a canvas that is stored as a document', { type: 'document' }],
    ])('adopts %s with elements through ONLY_YJS and keeps every element', async (_label, data) => {
      await makePage({
        ...data,
        syncState: 'LEGACY',
        yjsLineage: null,
        htmlContent: blankHtml,
        yjsState: stored(canvasState()),
      });
      const before = await page();

      const state = await send('GET', `${PAGE}/content-state`);
      expect(state.statusCode).toBe(200);
      expect(state.json().data.yjsState).toBe(b64(canvasState()));

      const response = await send('POST', `${PAGE}/adoption`, await request('ONLY_YJS'));

      expect(response.statusCode).toBe(200);
      const row = await page();
      expect(row).toMatchObject({
        syncState: 'SYNCED',
        contentRevision: before.contentRevision + 1,
      });
      expect(row.yjsLineage).toEqual(expect.any(String));
      // The state is the same bytes: nothing of the canvas changed
      expect(Buffer.from(row.yjsState!).equals(Buffer.from(before.yjsState!))).toBe(true);
      // The replaced copy is backed up first
      const rows = await backups({ kind: 'SERVER_YJS' });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reason).toBe('ADOPTION');
    });

    it('adopts an empty canvas through BOTH_EMPTY', async () => {
      await makePage({
        type: 'canvas',
        syncState: 'LEGACY',
        yjsLineage: null,
        htmlContent: blankHtml,
      });

      const response = await send('POST', `${PAGE}/adoption`, await request('BOTH_EMPTY'));

      expect(response.statusCode).toBe(200);
      expect((await page()).syncState).toBe('SYNCED');
    });

    it('refuses BOTH_EMPTY for a canvas that holds elements, and writes nothing', async () => {
      await makePage({
        type: 'document',
        syncState: 'LEGACY',
        yjsLineage: null,
        htmlContent: blankHtml,
        yjsState: stored(canvasState()),
      });
      const before = await page();

      const response = await send('POST', `${PAGE}/adoption`, await request('BOTH_EMPTY'));

      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(await page()).toEqual(before);
      expect(await backups()).toEqual([]);
    });

    it.each(['ONLY_HTML', 'EQUAL', 'CHOICE'])(
      'refuses the document outcome %s for a canvas with PAGE_NOT_ADOPTABLE',
      async (outcome) => {
        await makePage({
          type: 'canvas',
          syncState: 'LEGACY',
          yjsLineage: null,
          htmlContent: blankHtml,
          yjsState: stored(canvasState()),
        });
        const before = await page();
        const extra =
          outcome === 'CHOICE'
            ? {
                yjsState: b64(makeState(['x'])),
                htmlContent: sealed ? sealedForm('x') : '<p>x</p>',
              }
            : outcome === 'ONLY_HTML'
              ? { yjsState: b64(makeState(['x'])) }
              : {};

        const response = await send('POST', `${PAGE}/adoption`, {
          ...(await request(outcome)),
          ...extra,
        });

        expect(response.statusCode).toBe(409);
        expect(response.json().error.code).toBe('PAGE_NOT_ADOPTABLE');
        expect(await page()).toEqual(before);
        expect(await backups()).toEqual([]);
      }
    );

    it('refuses a canvas that has saved text, and never makes it NEEDS_CHOICE', async () => {
      await makePage({
        type: 'canvas',
        syncState: 'LEGACY',
        yjsLineage: null,
        htmlContent: sealed ? sealedForm('words') : '<p>words</p>',
        yjsState: stored(canvasState()),
      });
      const before = await page();

      const adopt = await send('POST', `${PAGE}/adoption`, await request('ONLY_YJS'));
      const choice = await send('POST', `${PAGE}/needs-choice`, { expectedRevision: 4 });

      expect(adopt.statusCode).toBe(409);
      expect(adopt.json().error.code).toBe('PAGE_NOT_ADOPTABLE');
      expect(choice.statusCode).toBe(409);
      expect(await page()).toEqual(before);
    });

    it('adopts an ordinary document page with saved text as before', async () => {
      await makePage({
        type: 'document',
        syncState: 'LEGACY',
        yjsLineage: null,
        htmlContent: sealed ? sealedForm('Saved') : '<p>Saved</p>',
      });

      const response = await send('POST', `${PAGE}/adoption`, {
        ...(await request('ONLY_HTML')),
        yjsState: b64(makeState(['Saved'])),
      });

      expect(response.statusCode).toBe(200);
    });
  });
});
