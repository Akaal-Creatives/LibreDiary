/**
 * Guards on enabling encryption and on granting key shares. Real routes, service
 * and organisation middleware; Prisma is a stateful in-memory fake, so no
 * database is used.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';

interface Share {
  userId: string;
  encryptedKey: string;
  nonce: string;
  sharedByPublicKey: string;
  updatedAt: Date;
}

type Where = Record<string, unknown>;

const state = vi.hoisted(() => ({
  userId: 'owner',
  isEncrypted: false,
  pagesWithData: 0,
  shares: new Map<string, unknown>(),
  keys: new Map<string, { publicKey: string; createdAt: Date }>(),
  requests: [] as unknown[],
  code: '',
  pages: [] as { organizationId: string; plainContent: string | null }[],
  indexFails: false,
}));

/** Equality, `{ in }`, `{ gt }` and `{ lt }`: all that the service uses */
const matches = vi.hoisted(
  () => (row: object, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, expected]) => {
      const actual = (row as Record<string, unknown>)[field];
      if (typeof expected !== 'object' || expected === null) return actual === expected;
      const filter = expected as { in?: unknown[]; gt?: Date; lt?: Date };
      if (filter.in) return filter.in.includes(actual);
      if (filter.gt) return (actual as Date) > filter.gt;
      if (filter.lt) return (actual as Date) < filter.lt;
      throw new Error(`Unsupported filter on ${field}`);
    })
);

const mockPrisma = vi.hoisted(() => {
  const org = () => ({ id: 'org-1', isEncrypted: state.isEncrypted, deletedAt: null });
  const shareKey = (where: { organizationId_userId: { userId: string } }) =>
    where.organizationId_userId.userId;
  const requests = () => state.requests as Record<string, unknown>[];
  const prisma = {
    organization: {
      findFirst: vi.fn(async () => org()),
      findUnique: vi.fn(async () => org()),
      update: vi.fn(async () => org()),
      updateManyAndReturn: vi.fn(async ({ data }: { data: { isEncrypted: boolean } }) => {
        if (state.isEncrypted) return [];
        state.isEncrypted = data.isEncrypted;
        return [{ ...org(), encryptionDisabledAt: null }];
      }),
    },
    organizationMember: {
      findUnique: vi.fn(
        async ({ where }: { where: { organizationId_userId: { userId: string } } }) => ({
          role: where.organizationId_userId.userId === 'member' ? 'MEMBER' : 'ADMIN',
        })
      ),
    },
    userEncryption: {
      findUnique: vi.fn(
        async ({ where }: { where: { userId: string } }) => state.keys.get(where.userId) ?? null
      ),
    },
    workspaceKeyShare: {
      findUnique: vi.fn(
        async ({ where }: { where: { organizationId_userId: { userId: string } } }) =>
          state.shares.get(shareKey(where)) ?? null
      ),
      create: vi.fn(async ({ data }: { data: { userId: string } }) => {
        if (state.shares.has(data.userId)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const row = { ...data, updatedAt: new Date() };
        state.shares.set(data.userId, row);
        return row;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { organizationId_userId: { userId: string } };
          data: object;
        }) => {
          const row = { ...(state.shares.get(shareKey(where)) as object), ...data };
          state.shares.set(shareKey(where), { ...row, updatedAt: new Date() });
          return row;
        }
      ),
      count: vi.fn(async () => state.shares.size),
      deleteMany: vi.fn(async () => {
        const count = state.shares.size;
        state.shares.clear();
        return { count };
      }),
    },
    encryptionChangeRequest: {
      create: vi.fn(async ({ data }: { data: object }) => {
        const row = {
          status: 'PENDING_VERIFICATION',
          ...data,
          id: `req-${requests().length}`,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        requests().push(row);
        return row;
      }),
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          requests().findLast((r) => matches(r, where)) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: object }) =>
        Object.assign(
          requests().find((r) => r.id === where.id)!,
          data,
          { updatedAt: new Date() }
        )
      ),
      updateMany: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
        const hits = requests().filter((r) => matches(r, where));
        for (const row of hits) Object.assign(row, data, { updatedAt: new Date() });
        return { count: hits.length };
      }),
    },
    page: {
      count: vi.fn(async () => state.pagesWithData),
      updateMany: vi.fn(
        async ({ where, data }: { where: { organizationId: string }; data: object }) => {
          const hits = state.pages.filter((p) => p.organizationId === where.organizationId);
          for (const row of hits) Object.assign(row, data);
          return { count: hits.length };
        }
      ),
    },
    file: { count: vi.fn(async () => 0) },
    database: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => [{ keyEpoch: 1 }]),
    $transaction: vi.fn(),
  };
  // A failed transaction writes nothing: restore what the fake changed
  prisma.$transaction.mockImplementation(async (run: (tx: typeof prisma) => unknown) => {
    const saved = structuredClone({
      isEncrypted: state.isEncrypted,
      requests: state.requests,
      pages: state.pages,
      shares: state.shares,
    });
    try {
      return await run(prisma);
    } catch (err) {
      Object.assign(state, saved);
      throw err;
    }
  });
  return prisma;
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../auth/auth.middleware.js', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.user = { id: state.userId, email: 'u@example.com', name: 'U' } as never;
  },
}));
vi.mock('../../../services/email.service.js', () => ({
  sendEncryptionChangeOtpEmail: async ({ code }: { code: string }) => {
    state.code = code;
  },
}));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
const { removeOrganizationsFromIndex } = vi.hoisted(() => ({
  removeOrganizationsFromIndex: vi.fn(),
}));
vi.mock('../../search/meilisearch.service.js', () => ({
  removeOrganizationsFromIndex,
  INDEX_REMOVAL_TIMEOUT_MS: 10_000,
}));

import { encryptionRoutes } from '../encryption.routes.js';
import { EXPIRATION } from '../../../utils/tokens.js';

const NOW = new Date('2026-01-01T12:00:00Z');

let app: FastifyInstance;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  state.userId = 'owner';
  state.isEncrypted = false;
  state.pagesWithData = 0;
  state.shares.clear();
  state.keys.clear();
  state.requests.length = 0;
  state.code = '';
  state.pages = [];
  state.indexFails = false;
  removeOrganizationsFromIndex.mockReset().mockImplementation(async () => {
    if (state.indexFails) throw new Error('SEARCH_INDEX_UNAVAILABLE');
  });
  for (const id of ['owner', 'admin', 'member']) {
    state.keys.set(id, { publicKey: `${id}-pk`, createdAt: NOW });
  }
  app = Fastify();
  await app.register(encryptionRoutes, { prefix: '/encryption' });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  vi.useRealTimers();
});

const post = (path: string, payload: object) =>
  app.inject({ method: 'POST', url: `/encryption/workspace/org-1/${path}`, payload });

const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

const enable = () =>
  post('enable', {
    encryptedKey: 'new-key',
    nonce: 'n',
    sharedByPublicKey: `${state.userId}-pk`,
  });

const requestAndVerify = async () => {
  await post('request-enable', { workspaceName: 'Acme' });
  expect((await post('verify-enable', { code: state.code })).statusCode).toBe(200);
};

const expectRefusedForVerification = async () => {
  const response = await enable();
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VERIFICATION_REQUIRED');
  expect(state.isEncrypted).toBe(false);
  expect(state.shares.size).toBe(0);
};

describe('enabling encryption', () => {
  it('needs no code for a workspace without data', async () => {
    const request = await post('request-enable', { workspaceName: 'Acme' });
    expect(request.json().data.requiresVerification).toBe(false);

    expect((await enable()).statusCode).toBe(200);
    expect(state.isEncrypted).toBe(true);
  });

  describe('a workspace with data', () => {
    beforeEach(() => {
      state.pagesWithData = 1;
    });

    it('enables after the code is verified', async () => {
      await requestAndVerify();

      expect((await enable()).statusCode).toBe(200);
      expect(state.isEncrypted).toBe(true);
      expect(state.requests).toEqual([expect.objectContaining({ status: 'COMPLETED' })]);
    });

    it('removes the readable copy of every page and the index of the workspace', async () => {
      state.pages = [
        { organizationId: 'org-1', plainContent: 'Secret' },
        // A page in the trash keeps its copy too, until it is cleared here
        { organizationId: 'org-1', plainContent: 'Old secret' },
        { organizationId: 'org-2', plainContent: 'Other workspace' },
      ];
      await requestAndVerify();

      expect((await enable()).statusCode).toBe(200);
      expect(state.pages.map((p) => p.plainContent)).toEqual([null, null, 'Other workspace']);
      expect(removeOrganizationsFromIndex).toHaveBeenCalledWith(['org-1']);
    });

    it('stays plain and keeps the verified request when the index cannot be cleared', async () => {
      state.pages = [{ organizationId: 'org-1', plainContent: 'Secret' }];
      state.indexFails = true;
      await requestAndVerify();

      const response = await enable();

      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('SEARCH_INDEX_UNAVAILABLE');
      expect(state.isEncrypted).toBe(false);
      expect(state.shares.size).toBe(0);
      expect(state.pages[0]!.plainContent).toBe('Secret');
      // The admin can try again with the same code
      state.indexFails = false;
      expect((await enable()).statusCode).toBe(200);
    });

    it('refuses a direct enable', async () => {
      await expectRefusedForVerification();
    });

    it('refuses an enable while the code is not verified', async () => {
      await post('request-enable', { workspaceName: 'Acme' });
      await expectRefusedForVerification();
    });

    it('refuses a second use of one verified request', async () => {
      await requestAndVerify();
      await enable();
      state.isEncrypted = false;
      state.shares.clear();

      await expectRefusedForVerification();
    });

    it("refuses another admin's verified request", async () => {
      await requestAndVerify();
      state.userId = 'admin';

      await expectRefusedForVerification();
    });

    it('refuses an old verified request', async () => {
      await requestAndVerify();
      later(EXPIRATION.OTP + 1);

      await expectRefusedForVerification();
    });

    it('refuses a verified disable request', async () => {
      await post('request-disable', { workspaceName: 'Acme' });
      await post('verify-disable', { code: state.code });

      await expectRefusedForVerification();
    });
  });
});

describe('granting a key share', () => {
  const grant = (targetUserId: string, sharedByPublicKey = `${state.userId}-pk`) =>
    post('key-shares', { targetUserId, encryptedKey: 'granted', nonce: 'n', sharedByPublicKey });

  const storedKey = (userId: string) =>
    (state.shares.get(userId) as Share | undefined)?.encryptedKey;

  const seedShare = (userId: string) =>
    state.shares.set(userId, {
      userId,
      encryptedKey: 'original',
      nonce: 'n',
      sharedByPublicKey: 'owner-pk',
      updatedAt: new Date(),
    });

  beforeEach(() => {
    state.isEncrypted = true;
    seedShare('owner');
    state.userId = 'admin';
  });

  it('grants a first share to a pending member', async () => {
    expect((await grant('member')).statusCode).toBe(201);
    expect(storedKey('member')).toBe('granted');
  });

  it.each(['owner', 'admin', 'member'])('refuses to overwrite the share of %s', async (target) => {
    seedShare(target);
    later(1000);

    const response = await grant(target);

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('KEY_SHARE_EXISTS');
    expect(storedKey(target)).toBe('original');
  });

  it('still refuses after the target changes only the recovery key', async () => {
    later(1000);
    // updateRecoveryKey moves updatedAt on the same row; createdAt stays
    Object.assign(state.keys.get('owner')!, { updatedAt: new Date() });

    expect((await grant('owner')).statusCode).toBe(409);
    expect(storedKey('owner')).toBe('original');
  });

  it('grants again once the target has a newer keypair, but only once', async () => {
    seedShare('member');
    later(1000);
    state.keys.set('member', { publicKey: 'member-pk-2', createdAt: new Date() });
    later(1000);

    expect((await grant('member')).statusCode).toBe(201);
    expect(storedKey('member')).toBe('granted');
    expect((await grant('member')).statusCode).toBe(409);
  });

  it("refuses a sender key that is not the caller's own", async () => {
    const response = await grant('member', 'owner-pk');

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('SENDER_KEY_MISMATCH');
    expect(state.shares.has('member')).toBe(false);
  });

  it('refuses a caller who has not set up encryption', async () => {
    state.keys.delete('admin');

    const response = await grant('member');

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('SENDER_KEY_MISMATCH');
    expect(state.shares.has('member')).toBe(false);
  });

  it('answers 409 when another grant wins the race', async () => {
    mockPrisma.workspaceKeyShare.findUnique.mockResolvedValueOnce(null);
    seedShare('member');

    expect((await grant('member')).statusCode).toBe(409);
    expect(storedKey('member')).toBe('original');
  });
});
