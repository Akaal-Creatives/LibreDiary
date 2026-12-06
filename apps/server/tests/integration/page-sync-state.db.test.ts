/**
 * The page sync state on PostgreSQL: the additive schema step over a database
 * with content, and the sync gate over a real websocket. Skipped unless
 * PAGE_SYNC_TEST_DATABASE_URL names a test database. It works in its own schema
 * with a test prefix and drops only that.
 *
 *   PAGE_SYNC_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test page-sync-state.db
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const databaseUrl = process.env.PAGE_SYNC_TEST_DATABASE_URL;
const PREFIX = 't31_';
const SCHEMA = `${PREFIX}sync_${process.pid}`;
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const WRITER = 'u-writer';

/** The schema as it was before this change: without what the change adds. */
function previousSchema(): string {
  let schema = readFileSync(join(SERVER_DIR, 'prisma/schema.prisma'), 'utf8');
  for (const added of [
    /^ *syncState +PageSyncState.*\n/m,
    /^ *yjsLineage +String\?.*\n/m,
    /^ *backups +PageContentBackup\[\].*\n/m,
    /^enum PageSyncState \{[\s\S]*?^\}\n/m,
    /^enum ContentBackup(Kind|Reason|Format) \{[\s\S]*?^\}\n/gm,
    /^model PageContentBackup \{[\s\S]*?^\}\n/m,
  ]) {
    const next = schema.replace(added, '');
    if (next === schema) throw new Error(`Not found in the schema: ${added}`);
    schema = next;
  }
  return schema;
}

function yjsState(text: string): Uint8Array<ArrayBuffer> {
  const doc = new Y.Doc();
  doc.getText('probe').insert(0, text);
  return new Uint8Array(Y.encodeStateAsUpdate(doc));
}

describe.skipIf(!databaseUrl)('page sync state on PostgreSQL', () => {
  let app: FastifyInstance;
  let db: PrismaClient;
  let sql: pg.Client;
  let token: string;
  let baseUrl: string;
  let before: unknown[];

  /** `prisma db push` as the entrypoint runs it: never with --accept-data-loss. */
  function push(url: string, schemaFile?: string) {
    const schema = schemaFile ? ['--schema', schemaFile] : [];
    execFileSync('pnpm', ['exec', 'prisma', 'db', 'push', ...schema], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });
  }

  async function contentHashes(): Promise<unknown[]> {
    const { rows } = await sql.query(
      `SELECT id, "contentRevision", "updatedAt",
         md5(coalesce("htmlContent", 'NULL')) AS html,
         md5(coalesce(encode("yjsState", 'hex'), 'NULL')) AS state
       FROM "${SCHEMA}"."Page" ORDER BY id`
    );
    return rows;
  }

  beforeAll(async () => {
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
       VALUES ('${WRITER}','w@example.com','Writer',true,now());
       INSERT INTO "Organization"(id,name,slug,"isEncrypted","updatedAt")
       VALUES ('plain','plain','plain',false,now());
       INSERT INTO "OrganizationMember"(id,"organizationId","userId",role,"updatedAt")
       VALUES ('m1','plain','${WRITER}','OWNER',now())`
    );
    for (const [id, html, state] of [
      ['p-both', '<p>SAVED newer text</p>', yjsState('frozen older text')],
      ['p-state', null, yjsState('only in the state')],
      ['p-blank', null, null],
    ] as const) {
      await sql.query(
        `INSERT INTO "Page"(id,"organizationId",title,"createdById","updatedAt",
           "htmlContent","yjsState","contentRevision")
         VALUES ($1,'plain',$1,'${WRITER}',now(),$2,$3,3)`,
        [id, html, state && Buffer.from(state)]
      );
    }
    before = await contentHashes();

    push(url.toString());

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
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    token = (await createSession({ userId: WRITER })).token;
  }, 120_000);

  afterAll(async () => {
    const { destroyHocuspocusServer } =
      await import('../../src/modules/collaboration/hocuspocus.js');
    await destroyHocuspocusServer();
    await app?.close();
    await db?.$disconnect();
    await sql?.end();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
  }, 60_000);

  const request = (method: 'GET' | 'PATCH', path: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1/organizations/plain/pages/${path}`,
      cookies: { session_token: token, csrf_token: 'csrf' },
      headers: { 'x-csrf-token': 'csrf' },
      payload,
    });

  /** Resolves with the refusal reason, or 'synced'. */
  async function connect(name: string, edit?: string): Promise<string> {
    let provider!: HocuspocusProvider;
    const doc = new Y.Doc();
    const outcome = await new Promise<string>((resolve) => {
      provider = new HocuspocusProvider({
        url: `ws://${baseUrl}/collaboration/plain/p-both`,
        name,
        document: doc,
        token,
        onSynced: () => resolve('synced'),
        onAuthenticationFailed: ({ reason }) => resolve(reason),
      });
    });
    if (edit) {
      doc.getText('probe').insert(0, edit);
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(false));
    }
    provider.destroy();
    return outcome;
  }

  const row = () => db.page.findUniqueOrThrow({ where: { id: 'p-both' } });

  it('leaves every page LEGACY with its content and revision unchanged', async () => {
    expect(await contentHashes()).toEqual(before);
    const pages = await db.page.findMany({ select: { syncState: true, yjsLineage: true } });
    expect(pages).toEqual(Array(3).fill({ syncState: 'LEGACY', yjsLineage: null }));
  });

  it('sends syncState and yjsLineage with a page, and takes neither from a client', async () => {
    const updated = await request('PATCH', 'p-both', {
      title: 'Renamed',
      syncState: 'SYNCED',
      yjsLineage: 'mine',
    });

    for (const response of [updated, await request('GET', 'p-both')]) {
      expect(response.json().data.page).toMatchObject({
        syncState: 'LEGACY',
        yjsLineage: null,
        canEdit: true,
        contentRevision: 3,
      });
    }
    expect(await row()).toMatchObject({ syncState: 'LEGACY', yjsLineage: null });
  });

  it('refuses a page that is not SYNCED and changes neither copy', async () => {
    const stored = await row();
    for (const syncState of ['LEGACY', 'NEEDS_CHOICE'] as const) {
      await db.page.update({ where: { id: 'p-both' }, data: { syncState } });
      expect(await connect('plain/p-both/L1')).toBe('page-not-synced');
    }
    const after = await row();
    expect(after.htmlContent).toBe(stored.htmlContent);
    expect(after.yjsState).toEqual(stored.yjsState);
  });

  it('syncs a SYNCED page under its lineage only, and never writes htmlContent', async () => {
    await db.page.update({
      where: { id: 'p-both' },
      data: { syncState: 'SYNCED', yjsLineage: 'L1' },
    });

    expect(await connect('plain/p-both/L0')).toBe('update-or-reload');
    expect(await connect('plain/p-both/L1', 'typed ')).toBe('synced');

    await vi.waitFor(
      async () => {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, new Uint8Array((await row()).yjsState!));
        expect(doc.getText('probe').toString()).toBe('typed frozen older text');
      },
      { timeout: 8000 }
    );
    expect((await row()).htmlContent).toBe('<p>SAVED newer text</p>');
  }, 20_000);

  it('keeps one saved copy for a repeated request, and drops them with the page', async () => {
    const copy = {
      organizationId: 'plain',
      pageId: 'p-blank',
      kind: 'SERVER_HTML' as const,
      reason: 'ADOPTION' as const,
      payloadFormat: 'HTML_PLAIN' as const,
      payload: new Uint8Array(Buffer.from('<p>x</p>')),
      contentHash: 'hash-1',
      createdById: WRITER,
    };
    await db.pageContentBackup.create({ data: copy });
    await expect(db.pageContentBackup.create({ data: copy })).rejects.toThrow();
    expect(await db.pageContentBackup.count()).toBe(1);

    await db.page.delete({ where: { id: 'p-blank' } });

    expect(await db.pageContentBackup.count()).toBe(0);
  });
});
