import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2EE_CLIENT_VERSION } from '@librediary/shared/utils';
import { ApiError } from '../api';
import { encryptionService } from '../encryption.service';
import { updateApp, updateRequired } from '../client-version';

const answer = (body: unknown, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status }))
  );

beforeEach(() => {
  updateRequired.value = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('updateRequired', () => {
  it('is set when the server refuses this version', async () => {
    answer({ success: false, error: { code: 'CLIENT_TOO_OLD', message: 'x' } }, 409);
    await expect(encryptionService.getData()).rejects.toBeInstanceOf(ApiError);
    expect(updateRequired.value).toBe(true);
  });

  it('is set when the server needs a higher version', async () => {
    answer({
      success: true,
      data: { isSetUp: false, minClientVersion: E2EE_CLIENT_VERSION + 1 },
    });
    await encryptionService.getStatus();
    expect(updateRequired.value).toBe(true);
  });

  it('stays off for this version, for a server that names none, and for other errors', async () => {
    answer({ success: true, data: { isSetUp: true, minClientVersion: E2EE_CLIENT_VERSION } });
    await encryptionService.getStatus();
    answer({ success: true, data: { isSetUp: true } });
    await encryptionService.getStatus();
    answer({ success: false, error: { code: 'ENCRYPTION_NOT_SET_UP', message: 'x' } }, 404);
    await expect(encryptionService.getData()).rejects.toBeInstanceOf(ApiError);
    expect(updateRequired.value).toBe(false);
  });

  it('sends the version of this client', async () => {
    answer({ success: true, data: {} });
    await encryptionService.getData();
    expect(vi.mocked(fetch).mock.calls[0]![0]).toMatch(
      new RegExp(`/encryption/data\\?clientVersion=${E2EE_CLIENT_VERSION}$`)
    );
  });
});

describe('updateApp', () => {
  const reload = vi.fn();

  beforeEach(() => {
    reload.mockReset();
    vi.stubGlobal('location', { ...window.location, reload });
  });

  function serviceWorker(registration: unknown) {
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistration: vi.fn(async () => registration) },
    });
  }

  it('waits until the new service worker is active, then reloads', async () => {
    const worker = Object.assign(new EventTarget(), { state: 'installing' });
    const update = vi.fn();
    serviceWorker({ update, installing: worker, waiting: null });
    const done = updateApp();
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    worker.state = 'installed';
    worker.dispatchEvent(new Event('statechange'));
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    worker.state = 'activated';
    worker.dispatchEvent(new Event('statechange'));
    await done;
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads after a time limit when the new service worker never starts', async () => {
    vi.useFakeTimers();
    try {
      serviceWorker({ update: vi.fn(), installing: new EventTarget(), waiting: null });
      const done = updateApp();
      await vi.runAllTimersAsync();
      await done;
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['there is no service worker', undefined],
    ['there is no newer one', { update: vi.fn(), installing: null, waiting: null }],
  ])('reloads when %s', async (_when, registration) => {
    serviceWorker(registration);
    await updateApp();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads when the update fails, and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    serviceWorker({ update: vi.fn().mockRejectedValue(new TypeError('offline')) });
    await updateApp();
    expect(logged).toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
