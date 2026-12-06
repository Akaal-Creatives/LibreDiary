/**
 * "The purge erases ciphertext only", on PostgreSQL. Skipped unless
 * ENCRYPTION_PURGE_TEST_DATABASE_URL names a test database. It works in its own
 * schema with a test prefix and drops only that.
 *
 *   ENCRYPTION_PURGE_TEST_DATABASE_URL=postgresql://... pnpm --filter @librediary/server test encryption-purge.db
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { encrypt, generateKey, serialise } from '@librediary/shared/crypto';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type * as EncryptionService from '../../src/modules/encryption/encryption.service.js';

const databaseUrl = process.env.ENCRYPTION_PURGE_TEST_DATABASE_URL;
const PREFIX = 't31_';
const SCHEMA = `${PREFIX}encryption_purge_${process.pid}`;
const USER = 'u-owner';
const HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const STATE = new Uint8Array([1, 2, 3, 4]);

async function seal(text: string): Promise<string> {
  const encrypted = await encrypt(new TextEncoder().encode(text), await generateKey());
  return Buffer.from(serialise(encrypted)).toString('base64');
}

describe.skipIf(!databaseUrl)('encrypted data purge on PostgreSQL', () => {
  let db: PrismaClient;
  let sealed: string;
  let service: typeof EncryptionService;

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
    (globalThis as unknown as { prisma: PrismaClient }).prisma = db;
    service = await import('../../src/modules/encryption/encryption.service.js');
    sealed = await seal('<p>Secret</p>');

    await db.user.create({
      data: { id: USER, email: `${USER}@example.com`, name: USER, emailVerified: true },
    });
    for (const id of ['due', 'recent', 'other']) {
      await db.organization.create({
        data: {
          id,
          name: id,
          slug: id,
          encryptionDisabledAt: id === 'recent' ? new Date() : new Date(0),
        },
      });
      await db.workspaceKeyShare.create({
        data: {
          organizationId: id,
          userId: USER,
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'public',
        },
      });
      const bodies: [string, string | null, string | null][] = [
        ['sealed', sealed, 'Older readable words'],
        ['html', '<p>Written later</p>', 'Written later'],
        ['hash', HASH, HASH],
        ['yjs', null, 'Collaborative text'],
      ];
      for (const [name, htmlContent, plainContent] of bodies) {
        await db.page.create({
          data: {
            id: `${id}-${name}`,
            organizationId: id,
            createdById: USER,
            title: name,
            htmlContent,
            plainContent,
            yjsState: STATE,
          },
        });
      }
      for (const [version, htmlContent] of [sealed, '<p>Readable</p>', HASH].entries()) {
        await db.pageVersion.create({
          data: {
            pageId: `${id}-html`,
            version: version + 1,
            title: 'V',
            htmlContent,
            createdById: USER,
          },
        });
        await db.template.create({
          data: {
            id: `${id}-template-${version + 1}`,
            organizationId: id,
            name: 'T',
            htmlContent,
            createdById: USER,
          },
        });
      }
    }
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    if (!SCHEMA.startsWith(PREFIX)) throw new Error(`Refusing to drop schema ${SCHEMA}`);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.end();
    vi.unstubAllEnvs();
  });

  const content = async (organizationId: string) => ({
    shares: await db.workspaceKeyShare.count({ where: { organizationId } }),
    pages: (await db.page.findMany({ where: { organizationId }, orderBy: { id: 'asc' } })).map(
      (p) => [p.title, p.htmlContent, p.plainContent, p.yjsState !== null, p.contentRevision]
    ),
    versions: (
      await db.pageVersion.findMany({
        where: { page: { organizationId } },
        orderBy: { version: 'asc' },
      })
    ).map((v) => v.htmlContent),
    templates: (
      await db.template.findMany({ where: { organizationId }, orderBy: { id: 'asc' } })
    ).map((t) => t.htmlContent),
  });

  it('clears the ciphertext of a due workspace and keeps everything readable', async () => {
    const others = await content('other');

    await expect(service.purgeEncryptedData('due')).resolves.toBe(true);

    expect(await content('due')).toEqual({
      shares: 0,
      pages: [
        ['hash', HASH, HASH, true, 0],
        ['html', '<p>Written later</p>', 'Written later', true, 0],
        ['sealed', null, 'Older readable words', true, 1],
        ['yjs', null, 'Collaborative text', true, 0],
      ],
      versions: [null, '<p>Readable</p>', HASH],
      templates: [null, '<p>Readable</p>', HASH],
    });
    expect(await content('other')).toEqual(others);
  });

  it('changes nothing within the grace period', async () => {
    const before = await content('recent');

    await expect(service.purgeEncryptedData('recent')).resolves.toBe(false);

    expect(await content('recent')).toEqual(before);
  });

  it('cancels a grace period once only', async () => {
    const cancel = (organizationId: string) =>
      service.cancelDisableEncryption({ organizationId, userId: USER });
    await db.organizationMember.create({
      data: { organizationId: 'recent', userId: USER, role: 'OWNER' },
    });

    await expect(cancel('recent')).resolves.toMatchObject({
      isEncrypted: true,
      encryptionDisabledAt: null,
    });
    await expect(cancel('recent')).rejects.toThrow('Workspace is not in encryption grace period');
  });
});
