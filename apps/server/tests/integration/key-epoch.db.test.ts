/**
 * LD-25.1 on PostgreSQL: the number of the workspace key. The additive schema step over a
 * database with key shares, and the rule that sealed content with the number of an old key is
 * refused and changes nothing. Skipped unless KEY_EPOCH_TEST_DATABASE_URL names a test
 * database. It works in its own schema with a test prefix and drops only that.
 *
 *   KEY_EPOCH_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test key-epoch.db
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { encrypt, generateKey, sealFile, serialise } from '@librediary/shared/crypto';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client.js';
import type * as EncryptionService from '../../src/modules/encryption/encryption.service.js';

const databaseUrl = process.env.KEY_EPOCH_TEST_DATABASE_URL;
const PREFIX = 't25_';
const SCHEMA = `${PREFIX}epoch_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ORG = 'org-1';
const USER = 'u-owner';
const PAGE = 'page-1';
const LINEAGE = 'lineage-1';

/** The schema as it was before this change. */
function previousSchema(): string {
  const schema = readFileSync(join(SERVER_DIR, 'prisma/schema.prisma'), 'utf8');
  const previous = schema
    .replace(/^ *(keyEpoch|htmlKeyEpoch|yjsKeyEpoch) +Int +@default.*\n/gm, '')
    .replace(/^ *retiredKeyShares .*\n/gm, '')
    .replace(/^model RetiredKeyShare \{[\s\S]*?^\}\n/m, '');
  if (/keyEpoch|RetiredKeyShare\b/i.test(previous.replace(/\/\/.*$/gm, ''))) {
    throw new Error('The previous schema still has key numbers');
  }
  return previous;
}

describe.skipIf(!databaseUrl)('the number of the workspace key on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let token: string;
  let storage: string;
  let key: Uint8Array;
  let encryption: typeof EncryptionService;

  function push(url: string, schemaFile?: string) {
    const schema = schemaFile ? ['--schema', schemaFile] : [];
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push', ...schema], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });
  }

  const migrate = () =>
    sql.query(readFileSync(join(SERVER_DIR, 'prisma/migrations/017_key_epoch.sql'), 'utf8'));

  beforeAll(async () => {
    key = await generateKey();
    storage = mkdtempSync(join(tmpdir(), PREFIX));
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', SCHEMA);
    const dir = mkdtempSync(join(tmpdir(), PREFIX));
    try {
      writeFileSync(join(dir, 'schema.prisma'), previousSchema());
      push(url.toString(), join(dir, 'schema.prisma'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    sql = new pg.Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`SET search_path TO "${SCHEMA}"`);
    await sql.query(
      `INSERT INTO "User"(id,email,name,"emailVerified","updatedAt")
       VALUES ('${USER}','o@example.com','Owner',true,now());
       INSERT INTO "Organization"(id,name,slug,"isEncrypted","updatedAt")
       VALUES ('${ORG}','org-1','org-1',true,now());
       INSERT INTO "OrganizationMember"(id,"organizationId","userId",role,"updatedAt")
       VALUES ('m1','${ORG}','${USER}','OWNER',now());
       INSERT INTO "WorkspaceKeyShare"(id,"organizationId","userId","encryptedKey",nonce,
         "sharedByPublicKey","updatedAt")
       VALUES ('s1','${ORG}','${USER}','share','nonce','sender',now());
       INSERT INTO "Page"(id,"organizationId",title,"createdById","updatedAt","htmlContent")
       VALUES ('old','${ORG}','old','${USER}',now(),'old text')`
    );
    // As on a live server: the push of the entrypoint, with rows in the table of the shares and
    // without --accept-data-loss. Then the SQL file, two times
    push(url.toString());
    await migrate();
    await migrate();

    url.searchParams.delete('schema');
    url.searchParams.set('options', `-c search_path=${SCHEMA}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema: SCHEMA }),
    });
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
    vi.stubEnv('STORAGE_LOCAL_PATH', storage);
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    const { buildApp } = await import('../../src/app.js');
    const { createSession } = await import('../../src/services/session.service.js');
    encryption = await import('../../src/modules/encryption/encryption.service.js');
    app = await buildApp();
    await app.ready();
    token = (await createSession({ userId: USER })).token;
  }, 120_000);

  afterAll(async () => {
    const { destroyHocuspocusServer } =
      await import('../../src/modules/collaboration/hocuspocus.js');
    await destroyHocuspocusServer();
    await app?.close();
    await db?.$disconnect();
    await sql?.end();
    rmSync(storage, { recursive: true, force: true });
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  }, 60_000);

  const request = (method: 'PATCH' | 'POST', path: string, payload: object) =>
    app.inject({
      method,
      url: `/api/v1/organizations/${ORG}/${path}`,
      cookies: { session_token: token, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      payload,
    });

  const read = (path: string, sessionToken = token) =>
    app.inject({ method: 'GET', url: path, cookies: { session_token: sessionToken } });
  const inOrg = (path: string) => `/api/v1/organizations/${ORG}/${path}`;

  async function seal(text: string): Promise<string> {
    const envelope = await encrypt(new TextEncoder().encode(text), key);
    return Buffer.from(serialise(envelope)).toString('base64');
  }

  async function given(
    org: { keyEpoch: number; isEncrypted?: boolean },
    page: Partial<Prisma.PageUncheckedCreateInput> = {}
  ) {
    await db.page.deleteMany({ where: { id: { not: 'old' } } });
    await db.organization.update({ where: { id: ORG }, data: { isEncrypted: true, ...org } });
    await db.page.create({
      data: { id: PAGE, organizationId: ORG, createdById: USER, title: 'Page', ...page },
    });
  }
  const current = () => db.page.findUniqueOrThrow({ where: { id: PAGE } });

  const OUTDATED = {
    success: false,
    error: { code: 'KEY_EPOCH_OUTDATED', details: { keyEpoch: 2 } },
  };

  beforeEach(() => given({ keyEpoch: 2 }));

  it('gives number 1 to everything that exists, and keeps the share and the content', async () => {
    const share = await db.workspaceKeyShare.findUniqueOrThrow({ where: { id: 's1' } });
    expect(share).toMatchObject({ encryptedKey: 'share', keyEpoch: 1 });
    const old = await db.page.findUniqueOrThrow({ where: { id: 'old' } });
    expect(old).toMatchObject({ htmlContent: 'old text', htmlKeyEpoch: 1, yjsKeyEpoch: 1 });
  });

  describe('a save of the body', () => {
    it.each([
      ['no number, as from an old client', undefined],
      ['the number of the old key', 1],
      ['a number that no key has yet', 3],
    ])('is refused with %s, and changes nothing', async (_name, keyEpoch) => {
      const before = await current();
      const answer = await request('PATCH', `pages/${PAGE}`, {
        htmlContent: await seal('new'),
        title: 'New title',
        expectedRevision: 0,
        keyEpoch,
      });
      expect(answer.statusCode).toBe(409);
      expect(answer.json()).toMatchObject(OUTDATED);
      expect(await current()).toEqual(before);
    });

    it('is stored with the number of the present key', async () => {
      const htmlContent = await seal('new');
      const answer = await request('PATCH', `pages/${PAGE}`, {
        htmlContent,
        expectedRevision: 0,
        keyEpoch: 2,
      });
      expect(answer.statusCode).toBe(200);
      expect(await current()).toMatchObject({ htmlContent, htmlKeyEpoch: 2 });
    });

    it('needs no number before the first rotation', async () => {
      await given({ keyEpoch: 1 });
      const htmlContent = await seal('new');
      const answer = await request('PATCH', `pages/${PAGE}`, { htmlContent, expectedRevision: 0 });
      expect(answer.statusCode).toBe(200);
      expect(await current()).toMatchObject({ htmlContent, htmlKeyEpoch: 1 });
    });

    it('needs no number in a workspace that is not encrypted', async () => {
      await given({ keyEpoch: 2, isEncrypted: false });
      const answer = await request('PATCH', `pages/${PAGE}`, {
        htmlContent: '<p>new</p>',
        expectedRevision: 0,
      });
      expect(answer.statusCode).toBe(200);
    });

    it('needs no number for a change without content', async () => {
      const answer = await request('PATCH', `pages/${PAGE}`, { title: 'New title' });
      expect(answer.statusCode).toBe(200);
      expect(await current()).toMatchObject({ title: 'New title', htmlKeyEpoch: 1 });
    });
  });

  describe('on a live page', () => {
    beforeEach(() => given({ keyEpoch: 2 }, { syncState: 'SYNCED', yjsLineage: LINEAGE }));

    it('checks the derived save, and records its number', async () => {
      const save = async (keyEpoch?: number) =>
        request('PATCH', `pages/${PAGE}`, {
          htmlContent: await seal('derived'),
          derived: true,
          yjsLineage: LINEAGE,
          keyEpoch,
        });
      expect((await save()).json()).toMatchObject(OUTDATED);
      expect(await current()).toMatchObject({ htmlContent: null });
      expect((await save(2)).statusCode).toBe(200);
      expect(await current()).toMatchObject({ htmlKeyEpoch: 2 });
    });

    it('checks a text that waits as an incoming copy, and records its number', async () => {
      const save = async (keyEpoch?: number) =>
        request('PATCH', `pages/${PAGE}`, {
          htmlContent: await seal('outside'),
          expectedRevision: 0,
          keyEpoch,
        });
      expect((await save()).json()).toMatchObject(OUTDATED);
      expect(await db.pageContentBackup.count({ where: { pageId: PAGE } })).toBe(0);
      expect((await save(2)).statusCode).toBe(202);
      const copy = await db.pageContentBackup.findFirstOrThrow({ where: { pageId: PAGE } });
      expect(copy.keyEpoch).toBe(2);
    });

    it('checks a device copy, and records its number', async () => {
      const save = async (keyEpoch?: number) =>
        request('POST', `pages/${PAGE}/device-copies`, {
          format: 'HTML_ENVELOPE',
          payload: Buffer.from(await seal('device')).toString('base64'),
          contentHash: 'a'.repeat(64),
          deviceLabel: 'Laptop',
          keyEpoch,
        });
      expect((await save()).json()).toMatchObject(OUTDATED);
      expect(await db.pageContentBackup.count({ where: { pageId: PAGE } })).toBe(0);
      expect((await save(2)).statusCode).toBe(201);
      const copy = await db.pageContentBackup.findFirstOrThrow({ where: { pageId: PAGE } });
      expect(copy.keyEpoch).toBe(2);
    });
  });

  describe('copies of stored content', () => {
    it('keep the numbers of their source', async () => {
      await given(
        { keyEpoch: 2 },
        { htmlContent: await seal('old'), htmlKeyEpoch: 1, yjsKeyEpoch: 2 }
      );
      const numbers = { htmlKeyEpoch: 1, yjsKeyEpoch: 2 };

      const version = await request('POST', `pages/${PAGE}/versions`, {});
      expect(version.statusCode).toBe(201);
      expect(await db.pageVersion.findFirstOrThrow({ where: { pageId: PAGE } })).toMatchObject(
        numbers
      );

      const duplicate = await request('POST', `pages/${PAGE}/duplicate`, {});
      expect(duplicate.statusCode).toBe(201);
      expect(await db.page.findFirstOrThrow({ where: { title: 'Page (copy)' } })).toMatchObject(
        numbers
      );

      const { createTemplateFromPage, createPageFromTemplate } =
        await import('../../src/modules/templates/templates.service.js');
      const template = await createTemplateFromPage(ORG, USER, PAGE, { name: 'T' });
      expect(template).toMatchObject(numbers);
      expect(await createPageFromTemplate(ORG, USER, template.id, {})).toMatchObject(numbers);
    });

    it('a restore takes the number of the version, and checks a text from the browser', async () => {
      const text = await seal('version');
      const make = (version: number, htmlContent: string | null) =>
        db.pageVersion.create({
          data: {
            id: `v${version}`,
            pageId: PAGE,
            version,
            title: 'V',
            htmlContent,
            createdById: USER,
          },
        });
      await make(1, text);
      await make(2, null);
      const restore = (id: string, body: object) =>
        request('POST', `pages/${PAGE}/versions/${id}/restore`, body);

      const fromBrowser = { expectedRevision: 0, htmlContent: await seal('browser') };
      const refused = await restore('v2', fromBrowser);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject(OUTDATED);
      expect(await current()).toMatchObject({ contentRevision: 0, htmlContent: null });
      expect((await restore('v2', { ...fromBrowser, keyEpoch: 2 })).statusCode).toBe(200);
      expect(await current()).toMatchObject({ htmlKeyEpoch: 2, contentRevision: 1 });

      // A text of an older key: the upgrade seals it again. After it, nothing would
      expect((await restore('v1', { expectedRevision: 1 })).json()).toMatchObject(OUTDATED);
      await db.organization.update({
        where: { id: ORG },
        data: { contentUpgradeStartedAt: new Date() },
      });
      expect((await restore('v1', { expectedRevision: 1 })).statusCode).toBe(200);
      expect(await current()).toMatchObject({ htmlContent: text, htmlKeyEpoch: 1 });
      // The text that this restore replaced keeps its own number
      const replaced = await db.pageVersion.findFirstOrThrow({ where: { beforeRestoreOf: 1 } });
      expect(replaced.htmlKeyEpoch).toBe(2);
      await db.organization.update({
        where: { id: ORG },
        data: { contentUpgradeStartedAt: null },
      });
    });
  });

  it('checks an upload, and records its number', async () => {
    const sealed = await sealFile(new TextEncoder().encode('file'), key, ORG);
    const upload = async (fields: Record<string, string>) => {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) form.append(name, value);
      form.append('file', new Blob([new Uint8Array(sealed)], { type: 'text/plain' }), 'a.txt');
      const encoded = new Response(form);
      return app.inject({
        method: 'POST',
        url: `/api/v1/organizations/${ORG}/files`,
        cookies: { session_token: token, csrf_token: 'csrf' },
        headers: {
          'x-csrf-token': 'csrf',
          'content-type': encoded.headers.get('content-type')!,
        },
        payload: Buffer.from(await encoded.arrayBuffer()),
      });
    };
    const refused = await upload({ encrypted: 'true' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject(OUTDATED);
    expect((await upload({ encrypted: 'true', keyEpoch: 'two' })).statusCode).toBe(400);
    expect(await db.file.count()).toBe(0);
    expect((await upload({ encrypted: 'true', keyEpoch: '2' })).statusCode).toBe(201);
    expect(await db.file.findFirstOrThrow()).toMatchObject({ encrypted: true, keyEpoch: 2 });
  });

  describe('an upload that is sent again after the key changed', () => {
    const ID_KEY = 'queued-0001-sealed';
    const send = async (content: Uint8Array, keyEpoch: string, idempotencyKey: string) => {
      const form = new FormData();
      form.append('encrypted', 'true');
      form.append('keyEpoch', keyEpoch);
      form.append('file', new Blob([new Uint8Array(content)], { type: 'image/png' }), 'a.png');
      const encoded = new Response(form);
      return app.inject({
        method: 'POST',
        url: inOrg('files'),
        cookies: { session_token: token, csrf_token: 'csrf' },
        headers: {
          'x-csrf-token': 'csrf',
          'idempotency-key': idempotencyKey,
          'content-type': encoded.headers.get('content-type')!,
        },
        payload: Buffer.from(await encoded.arrayBuffer()),
      });
    };
    beforeEach(async () => {
      await db.file.deleteMany();
      await db.idempotencyKey.deleteMany();
    });

    it('gets the first answer when the file was stored and only the answer was lost', async () => {
      await given({ keyEpoch: 1 });
      const content = await sealFile(new TextEncoder().encode('file'), key, ORG);
      const first = await send(content, '1', ID_KEY);
      expect(first.statusCode).toBe(201);
      await given({ keyEpoch: 2 });

      const again = await send(content, '1', ID_KEY);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect(await db.file.count()).toBe(1);
    });

    it('is refused when it was never stored, and the same key can be used again', async () => {
      const content = await sealFile(new TextEncoder().encode('file'), key, ORG);
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await send(content, '1', ID_KEY);
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject(OUTDATED);
      }
      expect(await db.file.count()).toBe(0);
      expect((await send(content, '2', `${ID_KEY}-2`)).statusCode).toBe(201);
      expect(await db.file.findFirstOrThrow()).toMatchObject({ keyEpoch: 2 });
    });
  });

  describe("a member's own share of an older key", () => {
    const OTHER = 'u-other';
    const STRANGER = 'u-stranger';
    const SHARE = `/api/v1/encryption/workspace/${ORG}/key-share`;
    const columns = { nonce: 'nonce', sharedByPublicKey: 'sender' };
    let otherToken: string;
    let strangerToken: string;

    beforeAll(async () => {
      const { createSession } = await import('../../src/services/session.service.js');
      await db.user.create({
        data: {
          id: OTHER,
          email: 'other@example.com',
          emailVerified: true,
          memberships: { create: { organizationId: ORG, role: 'MEMBER' } },
        },
      });
      await db.user.create({
        data: { id: STRANGER, email: 'stranger@example.com', emailVerified: true },
      });
      otherToken = (await createSession({ userId: OTHER })).token;
      strangerToken = (await createSession({ userId: STRANGER })).token;
    });
    beforeEach(async () => {
      await given({ keyEpoch: 3 });
      await db.retiredKeyShare.deleteMany();
      await db.workspaceKeyShare.deleteMany();
      await db.workspaceKeyShare.create({
        data: { organizationId: ORG, userId: USER, encryptedKey: 'third', keyEpoch: 3, ...columns },
      });
      for (const [userId, keyEpoch, encryptedKey] of [
        [USER, 1, 'first'],
        [USER, 2, 'second'],
        [OTHER, 1, 'first of the other member'],
      ] as const) {
        await db.retiredKeyShare.create({
          data: { organizationId: ORG, userId, keyEpoch, version: 1, encryptedKey, ...columns },
        });
      }
    });
    afterAll(async () => {
      await db.user.deleteMany({ where: { id: { in: [OTHER, STRANGER] } } });
    });

    it.each([
      [1, 'first'],
      [2, 'second'],
      [3, 'third'],
    ])('is given for number %i', async (keyEpoch, encryptedKey) => {
      const answer = await read(`${SHARE}?keyEpoch=${keyEpoch}`);
      expect(answer.statusCode).toBe(200);
      expect(answer.json().data).toMatchObject({
        userId: USER,
        keyEpoch,
        encryptedKey,
        version: 1,
        previousShare: null,
        ...columns,
      });
    });

    it('is not needed for the present share: without a number the answer is as before', async () => {
      const answer = await read(SHARE);
      expect(answer.statusCode).toBe(200);
      expect(answer.json()).toEqual((await read(`${SHARE}?keyEpoch=3`)).json());
      expect(answer.json().data).toMatchObject({ encryptedKey: 'third', keyEpoch: 3 });
    });

    it('is only the own one: the share of another member is never given', async () => {
      expect((await read(`${SHARE}?keyEpoch=1`, otherToken)).json().data).toMatchObject({
        userId: OTHER,
        encryptedKey: 'first of the other member',
      });
      // The owner has a share of number 2, this member has none
      const refused = await read(`${SHARE}?keyEpoch=2&userId=${USER}`, otherToken);
      expect(refused.statusCode).toBe(404);
      expect(refused.json().error.code).toBe('KEY_SHARE_NOT_FOUND');
    });

    it('is refused to a person who is no member', async () => {
      const answers = [
        await read(SHARE, strangerToken),
        await read(`${SHARE}?keyEpoch=1`, strangerToken),
      ];
      expect(answers[0]!.statusCode).toBeGreaterThanOrEqual(403);
      expect(answers[1]!.statusCode).toBe(answers[0]!.statusCode);
      expect(answers[1]!.body).not.toContain('first');
    });

    it('is not found for a number that no key has', async () => {
      expect((await read(`${SHARE}?keyEpoch=4`)).statusCode).toBe(404);
    });

    it.each(['0', '-1', '1.5', 'two', '', '99999999999999', '1&keyEpoch=2'])(
      'refuses the number "%s"',
      async (number) => {
        expect((await read(`${SHARE}?keyEpoch=${number}`)).statusCode).toBe(400);
      }
    );
  });

  describe('the answers that give sealed content name its key', () => {
    beforeEach(async () => {
      await given({ keyEpoch: 2 }, { syncState: 'SYNCED', yjsLineage: LINEAGE });
      await db.pageContentBackup.deleteMany();
    });

    const copy = (data: Partial<Prisma.PageContentBackupUncheckedCreateInput>) =>
      db.pageContentBackup.create({
        data: {
          organizationId: ORG,
          pageId: PAGE,
          kind: 'DEVICE_COPY',
          reason: 'DEVICE_MERGE',
          payloadFormat: 'HTML_ENVELOPE',
          payload: Buffer.from('sealed'),
          contentHash: 'a'.repeat(64),
          createdById: USER,
          ...data,
        },
      });

    it('a saved copy', async () => {
      const { id } = await copy({ keyEpoch: 2 });
      const { id: old } = await copy({ contentHash: 'b'.repeat(64) });
      const answer = async (copyId: string) =>
        (await read(inOrg(`pages/${PAGE}/saved-copies/${copyId}`))).json().data;
      expect(await answer(id)).toMatchObject({ format: 'HTML_ENVELOPE', keyEpoch: 2 });
      expect(await answer(old)).toMatchObject({ format: 'HTML_ENVELOPE', keyEpoch: 1 });
    });

    it('an incoming copy, in the list and in the claim', async () => {
      const { id } = await copy({
        kind: 'INCOMING_HTML',
        reason: 'EXTERNAL_WRITE',
        pending: true,
        keyEpoch: 2,
      });
      const list = (await read(inOrg(`pages/${PAGE}/incoming-copies`))).json().data;
      expect(list.copies).toEqual([expect.objectContaining({ id, keyEpoch: 2 })]);
      const claim = await request('POST', `pages/${PAGE}/incoming-copies/${id}/claim`, {});
      expect(claim.json().data).toMatchObject({ id, keyEpoch: 2 });
    });

    it('a page, a version, and the state of a version', async () => {
      await db.page.update({ where: { id: PAGE }, data: { htmlKeyEpoch: 2, yjsKeyEpoch: 2 } });
      const version = await db.pageVersion.create({
        data: {
          pageId: PAGE,
          version: 1,
          title: 'Page',
          yjsState: Buffer.from([1]),
          yjsFormat: 2,
          yjsKeyEpoch: 2,
          htmlKeyEpoch: 2,
          createdById: USER,
        },
      });
      const numbers = { htmlKeyEpoch: 2, yjsKeyEpoch: 2 };
      expect((await read(inOrg(`pages/${PAGE}`))).json().data.page).toMatchObject(numbers);
      const path = inOrg(`pages/${PAGE}/versions/${version.id}`);
      expect((await read(path)).json().data).toMatchObject(numbers);
      expect((await read(`${path}/yjs-state`)).json().data).toMatchObject({
        yjsFormat: 2,
        yjsKeyEpoch: 2,
      });
    });

    it('a file, by its id and by its path', async () => {
      await db.file.deleteMany();
      const name = '0b1c2d3e-aaaa-bbbb-cccc-1234567890ab.png';
      mkdirSync(join(storage, ORG), { recursive: true });
      writeFileSync(join(storage, ORG, name), 'sealed');
      const { id } = await db.file.create({
        data: {
          organizationId: ORG,
          name,
          originalName: 'a.png',
          mimeType: 'image/png',
          size: 6,
          storageType: 'LOCAL',
          storagePath: `${ORG}/${name}`,
          url: `/uploads/${ORG}/${name}`,
          encrypted: true,
          keyEpoch: 2,
          uploadedById: USER,
        },
      });
      for (const path of [inOrg(`files/${id}/download`), `/uploads/${ORG}/${name}`]) {
        const answer = await read(path);
        expect(answer.statusCode).toBe(200);
        expect(answer.headers['x-key-epoch']).toBe('2');
      }
      // The first key has no older one: nothing is looked up and nothing is named
      await db.organization.update({ where: { id: ORG }, data: { keyEpoch: 1 } });
      const answer = await read(`/uploads/${ORG}/${name}`);
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['x-key-epoch']).toBeUndefined();
    });
  });

  describe('a grant of the workspace key', () => {
    const MEMBER = 'u-member';
    const grant = (keyEpoch?: number) =>
      encryption.shareWorkspaceKey({
        organizationId: ORG,
        userId: USER,
        targetUserId: MEMBER,
        encryptedKey: 'granted',
        nonce: 'nonce',
        sharedByPublicKey: 'owner-key',
        keyEpoch,
      });
    const share = () =>
      db.workspaceKeyShare.findUnique({
        where: { organizationId_userId: { organizationId: ORG, userId: MEMBER } },
      });

    beforeEach(async () => {
      await db.user.deleteMany({ where: { id: MEMBER } });
      await db.userEncryption.deleteMany();
      await db.user.create({
        data: {
          id: MEMBER,
          email: 'm@example.com',
          memberships: { create: { organizationId: ORG, role: 'MEMBER' } },
        },
      });
      for (const [userId, publicKey] of [
        [USER, 'owner-key'],
        [MEMBER, 'member-key'],
      ] as const) {
        await db.userEncryption.create({
          data: { userId, publicKey, encryptedPrivateKey: 'x', keySalt: 'x', keyParams: {} },
        });
      }
    });

    it.each([undefined, 1, 3])('is refused with the number %s of another key', async (number) => {
      await expect(grant(number)).rejects.toMatchObject({
        message: 'KEY_EPOCH_OUTDATED',
        keyEpoch: 2,
      });
      expect(await share()).toBeNull();
    });

    it('is stored with the number of the present key', async () => {
      await db.organization.update({ where: { id: ORG }, data: { keyEpoch: 1 } });
      await grant(1);
      expect(await share()).toMatchObject({ encryptedKey: 'granted', keyEpoch: 1 });
    });

    it('is refused in the classical form after the first key', async () => {
      await expect(grant(2)).rejects.toThrow('Hybrid key required');
      expect(await share()).toBeNull();
    });

    it('waits for a new key that is being made, and is then refused', async () => {
      const other = new pg.Client({ connectionString: databaseUrl });
      await other.connect();
      try {
        await other.query(`SET search_path TO "${SCHEMA}"; BEGIN`);
        await other.query(`UPDATE "Organization" SET "keyEpoch" = 3 WHERE id = '${ORG}'`);
        const outcome = grant(2).then(
          () => 'stored',
          (error: Error) => error.message
        );
        // The grant is blocked by the open transaction
        await vi.waitFor(async () => {
          const { rows } = await sql.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND wait_event_type = 'Lock' AND query LIKE '%"Organization"%'`
          );
          expect(rows.length).toBeGreaterThan(0);
        }, 5000);
        await other.query('COMMIT');
        expect(await outcome).toBe('KEY_EPOCH_OUTDATED');
        expect(await share()).toBeNull();
      } finally {
        await other.end();
      }
    });
  });

  describe('the live document', () => {
    const target = (keyEpoch: number) => ({
      organizationId: ORG,
      pageId: PAGE,
      lineage: LINEAGE,
      format: 2 as const,
      keyEpoch,
    });

    it('is loaded and stored only under the number of the present key', async () => {
      await given({ keyEpoch: 2 }, { syncState: 'SYNCED', yjsLineage: LINEAGE });
      await db.organization.update({ where: { id: ORG }, data: { contentFormat: 2 } });
      const { loadDocument, storeDocument } =
        await import('../../src/modules/collaboration/collaboration.service.js');
      try {
        await expect(loadDocument(target(1))).rejects.toThrow('PAGE_NOT_SYNCED');
        expect(await storeDocument(target(1), Buffer.from([1]), USER)).toBe(false);
        expect(await current()).toMatchObject({ yjsState: null });
        expect(await storeDocument(target(2), Buffer.from([1]), USER)).toBe(true);
        expect(await current()).toMatchObject({ yjsFormat: 2, yjsKeyEpoch: 2 });
        expect(await loadDocument(target(2))).not.toBeNull();
        // Entries of an old key must not be mixed with new ones
        await db.page.update({ where: { id: PAGE }, data: { yjsKeyEpoch: 1 } });
        await expect(loadDocument(target(2))).rejects.toThrow('PAGE_NOT_SYNCED');
        expect(await storeDocument(target(2), Buffer.from([2]), USER)).toBe(false);
      } finally {
        await db.organization.update({ where: { id: ORG }, data: { contentFormat: 1 } });
      }
    });
  });
});
