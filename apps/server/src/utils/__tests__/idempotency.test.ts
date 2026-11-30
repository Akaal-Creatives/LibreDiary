import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { idempotencyKey: { create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() } },
}));
vi.mock('../../lib/prisma.js', () => ({ prisma: mockPrisma }));

import { Prisma } from '../../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  hashRequest,
  isValidIdempotencyKey,
  readIdempotencyKey,
  releaseIdempotencyKey,
  IDEMPOTENCY_STALE_MS,
} from '../idempotency.js';

const target = { organizationId: 'org-1', scope: 'notion-import:user-1', key: 'key-12345678' };
const now = new Date('2026-11-29T12:00:00.000Z');
const conflict = () =>
  new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });

beforeEach(() => vi.clearAllMocks());

describe('claimIdempotencyKey', () => {
  it('runs when the key is new', async () => {
    mockPrisma.idempotencyKey.create.mockResolvedValue({});
    await expect(claimIdempotencyKey(target, 'h1', now)).resolves.toEqual({ outcome: 'run' });
  });

  it('replays a succeeded key', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(conflict());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: 'h1',
      status: 'succeeded',
      responseStatus: 201,
      responseBody: { ok: true },
    });
    await expect(claimIdempotencyKey(target, 'h1', now)).resolves.toEqual({
      outcome: 'replay',
      status: 201,
      body: { ok: true },
    });
  });

  it('reports a mismatch when the body differs', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(conflict());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: 'other',
      status: 'succeeded',
    });
    await expect(claimIdempotencyKey(target, 'h1', now)).resolves.toEqual({ outcome: 'mismatch' });
  });

  it('takes over a failed or stale key in one conditional update', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(conflict());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({ requestHash: 'h1', status: 'failed' });
    mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });
    await expect(claimIdempotencyKey(target, 'h1', now)).resolves.toEqual({ outcome: 'run' });
    const where = mockPrisma.idempotencyKey.updateMany.mock.calls[0]![0].where;
    expect(where.OR).toEqual([
      { status: 'failed' },
      { status: 'in_progress', lockedAt: { lt: new Date(now.getTime() - IDEMPOTENCY_STALE_MS) } },
    ]);
  });

  it('reports in progress when another request holds a fresh claim', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(conflict());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: 'h1',
      status: 'in_progress',
    });
    mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 0 });
    await expect(claimIdempotencyKey(target, 'h1', now)).resolves.toEqual({
      outcome: 'in_progress',
    });
  });

  it('fails loudly on a succeeded key with no stored response', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(conflict());
    mockPrisma.idempotencyKey.findUnique.mockResolvedValue({
      requestHash: 'h1',
      status: 'succeeded',
      responseStatus: null,
    });
    await expect(claimIdempotencyKey(target, 'h1', now)).rejects.toThrow(
      /without a stored response/
    );
  });

  it('passes on errors that are not a unique violation', async () => {
    mockPrisma.idempotencyKey.create.mockRejectedValue(new Error('connection lost'));
    await expect(claimIdempotencyKey(target, 'h1', now)).rejects.toThrow('connection lost');
  });
});

describe('helpers', () => {
  it('releases only an in-progress claim', async () => {
    mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });
    await releaseIdempotencyKey(target);
    expect(mockPrisma.idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: { ...target, status: 'in_progress' },
      data: { status: 'failed' },
    });
  });

  it.each(['short', 'has space 12345', 'x'.repeat(129), 42, undefined])('refuses key %j', (key) => {
    expect(isValidIdempotencyKey(key)).toBe(false);
  });

  it('accepts a UUID key', () => {
    expect(isValidIdempotencyKey('0b6f3c1e-9d7a-4f8e-a2b1-3c4d5e6f7a8b')).toBe(true);
  });

  it('hashes parts so that a boundary shift changes the hash', () => {
    expect(hashRequest('ab', 'c')).not.toBe(hashRequest('a', 'bc'));
  });
});

describe('readIdempotencyKey', () => {
  it('returns the key, undefined when absent, and null when malformed', () => {
    expect(readIdempotencyKey({ 'idempotency-key': 'upload-key-0001' })).toBe('upload-key-0001');
    expect(readIdempotencyKey({})).toBeUndefined();
    expect(readIdempotencyKey({ 'idempotency-key': 'bad key!' })).toBeNull();
    expect(readIdempotencyKey({ 'idempotency-key': ['a-key-0001', 'b-key-0001'] })).toBeNull();
  });
});
