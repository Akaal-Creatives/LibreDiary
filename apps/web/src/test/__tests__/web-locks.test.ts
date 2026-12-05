import { describe, it, expect, vi } from 'vitest';
import { createWebLocks } from '../web-locks';

/** Take a lock and hold it until the returned function is called. */
function hold(locks: LockManager, mode: LockMode) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const granted = vi.fn();
  const done = locks.request('n', { mode }, (lock) => {
    granted(lock);
    return released;
  });
  return { granted, done, release };
}

const tryExclusive = (locks: LockManager) =>
  locks.request('n', { mode: 'exclusive', ifAvailable: true }, (lock) => lock !== null);

describe('createWebLocks', () => {
  it('grants two shared locks together', async () => {
    const { locks, held } = createWebLocks();
    const a = hold(locks, 'shared');
    const b = hold(locks, 'shared');
    await vi.waitFor(() => expect(b.granted).toHaveBeenCalled());
    expect(held('n')).toEqual(['shared', 'shared']);
    a.release();
    b.release();
    await Promise.all([a.done, b.done]);
    expect(held('n')).toEqual([]);
  });

  it('gives null to an exclusive ifAvailable request while a shared lock is held', async () => {
    const { locks } = createWebLocks();
    const a = hold(locks, 'shared');
    await expect(tryExclusive(locks)).resolves.toBe(false);
    a.release();
    await a.done;
    await expect(tryExclusive(locks)).resolves.toBe(true);
  });

  it('runs a waiting request after the release', async () => {
    const { locks } = createWebLocks();
    const a = hold(locks, 'exclusive');
    const b = hold(locks, 'shared');
    await vi.waitFor(() => expect(a.granted).toHaveBeenCalled());
    expect(b.granted).not.toHaveBeenCalled();
    a.release();
    await a.done;
    await vi.waitFor(() => expect(b.granted).toHaveBeenCalled());
    b.release();
    await b.done;
  });
});
