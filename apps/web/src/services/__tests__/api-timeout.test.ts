import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from '../api';

/** A request that only ends when it is aborted. */
function hang(init: RequestInit | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('aborted', 'AbortError'))
    );
  });
}

describe('api request timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['no answer', (_url: string, init?: RequestInit) => hang(init)],
    [
      'a body that never ends',
      async (_url: string, init?: RequestInit) => ({
        headers: new Headers(),
        status: 200,
        json: () => hang(init),
      }),
    ],
  ])('reports %s within the time limit as NETWORK_ERROR', async (_name, fetchImpl) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(fetchImpl));

    const result = expect(api.patch('/x', {}, { timeoutMs: 1000 })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
    await vi.advanceTimersByTimeAsync(1000);

    await result;
  });

  it('leaves a request without a limit alone and clears the timer after an answer', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      headers: new Headers(),
      status: 200,
      json: async () => ({ success: true, data: 1 }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await api.patch('/x', {});
    expect(fetchMock.mock.calls[0]![1]!.signal).toBeUndefined();

    await api.patch('/x', {}, { timeoutMs: 1000 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what an error tells about the answer', () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (status: number, headers: Record<string, string>, body: () => unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status, headers: new Headers(headers), json: async () => body() }))
    );
  const refusal = () => ({ success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'x' } });

  it.each([
    ['42', 42_000],
    ['0', 0],
    ['Wed, 31 Dec 2026 10:00:00 GMT', undefined],
    ['-5', undefined],
  ])('reads Retry-After %j', async (value, retryAfterMs) => {
    answer(429, { 'Retry-After': value }, refusal);

    await expect(api.get('/x')).rejects.toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
      status: 429,
      retryAfterMs,
    });
  });

  it('keeps the status of an answer that is no JSON', async () => {
    answer(503, {}, () => {
      throw new SyntaxError('<html>');
    });

    await expect(api.get('/x')).rejects.toMatchObject({ code: 'PARSE_ERROR', status: 503 });
  });

  it('has no status without an answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));

    await expect(api.get('/x')).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: undefined });
  });
});
