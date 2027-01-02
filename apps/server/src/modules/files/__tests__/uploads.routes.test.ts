/**
 * GET /uploads/:orgId/:file serves a local upload to a member of the organisation, or to
 * anyone with a valid signed URL. Real files in a temporary folder; no database.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

const state = vi.hoisted(() => ({ root: '' }));
const { mockGetSessionByToken, mockFindMember, mockFindFile } = vi.hoisted(() => ({
  mockGetSessionByToken: vi.fn(),
  mockFindMember: vi.fn(),
  mockFindFile: vi.fn(),
}));

vi.mock('../../../config/index.js', () => ({
  env: {
    APP_SECRET: 'uploads-route-test-secret-of-at-least-32-chars',
    UPLOAD_URL_TTL_SECONDS: 3600,
    get STORAGE_LOCAL_PATH() {
      return state.root;
    },
  },
}));
vi.mock('../../../services/session.service.js', () => ({
  getSessionByToken: mockGetSessionByToken,
}));
vi.mock('../../../lib/prisma.js', () => ({
  prisma: { organizationMember: { findFirst: mockFindMember }, file: { findFirst: mockFindFile } },
}));

import { uploadsRoutes } from '../uploads.routes.js';
import { signUploadPath } from '../../../lib/upload-signing.js';

const FILE = '0b1c2d3e-aaaa-bbbb-cccc-1234567890ab.png';
const KEY = `org-1/${FILE}`;
const CONTENT = 'image-bytes';

function signed(key: string, now = Date.now()): string {
  const { exp, sig } = signUploadPath(key, now);
  return `/uploads/${key}?exp=${exp}&sig=${sig}`;
}

describe('GET /uploads/:orgId/:file', () => {
  let app: FastifyInstance;
  let tmp: string;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-route-'));
    state.root = path.join(tmp, 'uploads');
    fs.mkdirSync(path.join(state.root, 'org-1'), { recursive: true });
    fs.writeFileSync(path.join(state.root, KEY), CONTENT);
    // A file next to the upload folder: no URL may ever reach it
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP-SECRET-CONTENT');

    app = Fastify({ logger: false });
    await app.register(cookie);
    await app.register(uploadsRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockGetSessionByToken.mockReset().mockResolvedValue({
      id: 'session-1',
      user: { id: 'user-1', deletedAt: null },
    });
    mockFindMember.mockReset().mockResolvedValue({ organization: { keyEpoch: 1 } });
    mockFindFile.mockReset().mockResolvedValue({ keyEpoch: 2 });
  });

  describe('allows', () => {
    it('a member of the organisation, with private cache headers', async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/uploads/${KEY}`,
        cookies: { session_token: 'valid-session' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(CONTENT);
      expect(response.headers['cache-control']).toBe('private, max-age=3600');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['cross-origin-resource-policy']).toBe('same-site');
      expect(mockGetSessionByToken).toHaveBeenCalledWith('valid-session');
      expect(mockFindMember).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: 'org-1', userId: 'user-1', organization: { deletedAt: null } },
        })
      );
    });

    it('a valid signed URL, with no session', async () => {
      const response = await app.inject({ method: 'GET', url: signed(KEY) });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(CONTENT);
      expect(response.headers['cache-control']).toBe('private, max-age=3600');
      expect(mockGetSessionByToken).not.toHaveBeenCalled();
    });
  });

  describe('the number of the key that sealed the file', () => {
    const asMember = () =>
      app.inject({
        method: 'GET',
        url: `/uploads/${KEY}`,
        cookies: { session_token: 'valid-session' },
      });

    it('is not looked up in a workspace that has only its first key', async () => {
      expect((await asMember()).headers['x-key-epoch']).toBeUndefined();
      expect(mockFindFile).not.toHaveBeenCalled();
    });

    it('comes from the record of the file after the workspace got another key', async () => {
      mockFindMember.mockResolvedValue({ organization: { keyEpoch: 3 } });
      expect((await asMember()).headers['x-key-epoch']).toBe('2');
      expect(mockFindFile).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'org-1', storagePath: KEY } })
      );
      mockFindFile.mockResolvedValue({ keyEpoch: 1 });
      expect((await asMember()).headers['x-key-epoch']).toBeUndefined();
    });
  });

  describe('refuses with 404', () => {
    async function expectNotFound(url: string, headers: Record<string, string> = {}) {
      const response = await app.inject({ method: 'GET', url, headers });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain(CONTENT);
      expect(response.body).not.toContain('TOP-SECRET-CONTENT');
    }

    it('no session and no signature', async () => {
      await expectNotFound(`/uploads/${KEY}`);
    });

    it('a bad signature', async () => {
      const { exp } = signUploadPath(KEY);
      await expectNotFound(`/uploads/${KEY}?exp=${exp}&sig=${'A'.repeat(43)}`);
    });

    it('an expired signature', async () => {
      await expectNotFound(signed(KEY, Date.now() - 3 * 24 * 60 * 60 * 1000));
    });

    it('a signature made with another key', async () => {
      const { exp } = signUploadPath(KEY);
      const forged = createHmac('sha256', 'another-key')
        .update(`${KEY}\n${exp}`)
        .digest('base64url');
      await expectNotFound(`/uploads/${KEY}?exp=${exp}&sig=${forged}`);
    });

    it('a signature of another organisation', async () => {
      const other = signed(`org-2/${FILE}`).replace('/org-2/', '/org-1/');
      await expectNotFound(other);
    });

    it('a member of another organisation', async () => {
      mockFindMember.mockResolvedValue(null);
      await expectNotFound(`/uploads/${KEY}`, { cookie: 'session_token=valid-session' });
    });

    it('a deleted user', async () => {
      mockGetSessionByToken.mockResolvedValue({
        id: 'session-1',
        user: { id: 'user-1', deletedAt: new Date() },
      });
      await expectNotFound(`/uploads/${KEY}`, { cookie: 'session_token=valid-session' });
      expect(mockFindMember).not.toHaveBeenCalled();
    });

    it('an invalid session', async () => {
      mockGetSessionByToken.mockResolvedValue(null);
      await expectNotFound(`/uploads/${KEY}`, { cookie: 'session_token=old-session' });
    });

    it('an API token alone (Bearer is not accepted)', async () => {
      await expectNotFound(`/uploads/${KEY}`, { authorization: 'Bearer ld_good' });
      expect(mockGetSessionByToken).not.toHaveBeenCalled();
    });

    it('a file that does not exist, even with a valid signature', async () => {
      await expectNotFound(signed('org-1/missing.png'));
    });

    it.each([
      '/uploads/org-1/..',
      '/uploads/org-1/%2e%2e',
      '/uploads/org-1/..%2Fsecret.txt',
      '/uploads/org-1/%2e%2e%2fsecret.txt',
      '/uploads/..%2F..%2Fsecret.txt/x.png',
      '/uploads/org-1%2F..%2F../secret.txt',
      '/uploads/../secret.txt',
      '/uploads/org-1/sub/file.png',
      '/uploads/org-1/file.tar.gz',
      '/uploads/org-1/.hidden',
      '/uploads/org-1/',
    ])('the path %s', async (url) => {
      await expectNotFound(url, { cookie: 'session_token=valid-session' });
    });
  });
});
