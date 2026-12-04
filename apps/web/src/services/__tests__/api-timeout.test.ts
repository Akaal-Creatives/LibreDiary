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
