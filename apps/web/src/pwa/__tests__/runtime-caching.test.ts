import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RegExpRoute, Router } from 'workbox-routing';
import { CacheFirst, NetworkFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { buildRuntimeCaching } from '../runtime-caching';
import { createCacheStorage } from '@/test/cache-storage';

const APP_ORIGIN = 'https://app.example.com';

function routeFor(apiUrl: string | undefined, cacheName: string): RegExpRoute {
  // The last one of a cache: the fresh page reads come first
  const entry = buildRuntimeCaching(apiUrl).findLast((e) => e.options?.cacheName === cacheName);
  if (!entry || !(entry.urlPattern instanceof RegExp)) {
    throw new Error(`No RegExp route for cache ${cacheName}`);
  }
  return new RegExpRoute(entry.urlPattern, () => Promise.resolve(new Response()));
}

function matches(route: RegExpRoute, href: string): boolean {
  const url = new URL(href);
  const result = route.match({
    url,
    sameOrigin: url.origin === APP_ORIGIN,
    request: new Request(href),
    event: {} as ExtendableEvent,
  });
  return Boolean(result);
}

describe('buildRuntimeCaching', () => {
  beforeEach(() => {
    vi.stubGlobal('location', new URL(`${APP_ORIGIN}/`));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('same-origin API (VITE_API_URL unset)', () => {
    it('matches a full page URL in the page-content cache', () => {
      const route = routeFor(undefined, 'page-content');
      expect(matches(route, `${APP_ORIGIN}/api/v1/organizations/org1/pages/page1`)).toBe(true);
    });

    it('matches org-scoped API GETs in the api-cache', () => {
      const route = routeFor(undefined, 'api-cache');
      expect(matches(route, `${APP_ORIGIN}/api/v1/organizations/org1/pages`)).toBe(true);
      expect(matches(route, `${APP_ORIGIN}/api/v1/organizations/org1/databases/db1`)).toBe(true);
    });

    it('never caches auth, encryption, admin or backup endpoints', () => {
      const route = routeFor(undefined, 'api-cache');
      expect(matches(route, `${APP_ORIGIN}/api/v1/auth/me`)).toBe(false);
      expect(matches(route, `${APP_ORIGIN}/api/v1/auth/ws-token`)).toBe(false);
      expect(matches(route, `${APP_ORIGIN}/api/v1/encryption/keys`)).toBe(false);
      expect(matches(route, `${APP_ORIGIN}/api/v1/admin/users`)).toBe(false);
      expect(matches(route, `${APP_ORIGIN}/api/v1/organizations/org1/backups`)).toBe(false);
      expect(matches(route, `${APP_ORIGIN}/api/v1/organizations/org1/backups/b1/download`)).toBe(
        false
      );
    });

    it('still caches the version list and one version', () => {
      const versions = `${APP_ORIGIN}/api/v1/organizations/org1/pages/page1/versions`;
      for (const href of [versions, `${versions}/v1`]) {
        expect(matches(routeFor(undefined, 'api-cache'), href)).toBe(true);
      }
    });

    it('never caches the state of a page or version, which the server sends decrypted', () => {
      const page = `${APP_ORIGIN}/api/v1/organizations/org1/pages/page1`;
      const states = [
        `${page}/yjs-state`,
        `${page}/versions/v1/yjs-state`,
        `${page}/content-state`,
      ];
      for (const href of states.flatMap((state) => [state, `${state}?x=1`])) {
        for (const entry of buildRuntimeCaching(undefined)) {
          const route = routeFor(undefined, entry.options!.cacheName!);
          expect(matches(route, href), entry.options!.cacheName).toBe(false);
        }
      }
    });

    it('does not match the same path on another origin', () => {
      const route = routeFor(undefined, 'api-cache');
      expect(matches(route, 'https://evil.example.org/api/v1/organizations/org1/pages')).toBe(
        false
      );
    });

    it('matches uploads served from the app origin', () => {
      const route = routeFor(undefined, 'uploads-cache');
      expect(matches(route, `${APP_ORIGIN}/uploads/org1/file.png`)).toBe(true);
    });

    it('caches same-origin uploads with status 200 only', () => {
      const entry = buildRuntimeCaching(undefined).find(
        (e) => e.options?.cacheName === 'uploads-cache'
      );
      expect(entry?.handler).toBe('CacheFirst');
      expect(entry?.options?.cacheableResponse?.statuses).toEqual([200]);
    });
  });

  describe('cross-origin API (VITE_API_URL set)', () => {
    const API = 'https://api.example.com/api/v1';

    it('matches full cross-origin URLs from index 0', () => {
      expect(
        matches(
          routeFor(API, 'page-content'),
          'https://api.example.com/api/v1/organizations/o/pages/p'
        )
      ).toBe(true);
      expect(
        matches(routeFor(API, 'api-cache'), 'https://api.example.com/api/v1/organizations/o/pages')
      ).toBe(true);
      expect(
        matches(routeFor(API, 'uploads-cache'), 'https://api.example.com/uploads/o/file.png')
      ).toBe(true);
    });

    it('never stores an opaque response (status 0): it could be a refusal that looks like an image', () => {
      const entry = buildRuntimeCaching(API).find((e) => e.options?.cacheName === 'uploads-cache');
      expect(entry?.options?.cacheableResponse?.statuses).toEqual([200]);
    });

    it('revalidates cross-origin uploads, so a lost membership is seen on the next read', () => {
      const entry = buildRuntimeCaching(API).find((e) => e.options?.cacheName === 'uploads-cache');
      expect(entry?.handler).toBe('StaleWhileRevalidate');
    });

    it('does not match the same path on another origin', () => {
      expect(
        matches(routeFor(API, 'api-cache'), 'https://evil.example.org/api/v1/organizations/o/pages')
      ).toBe(false);
      expect(
        matches(routeFor(API, 'api-cache'), `${APP_ORIGIN}/api/v1/organizations/o/pages`)
      ).toBe(false);
    });

    it('accepts a trailing slash on VITE_API_URL', () => {
      expect(
        matches(
          routeFor(`${API}/`, 'api-cache'),
          'https://api.example.com/api/v1/organizations/o/pages'
        )
      ).toBe(true);
    });
  });

  it('rejects a VITE_API_URL that is not http(s) or a path', () => {
    expect(() => buildRuntimeCaching('ftp://api.example.com/api/v1')).toThrow();
    expect(() => buildRuntimeCaching('api/v1')).toThrow();
  });
});

describe('page reads through the generated routes', () => {
  const PAGE = `${APP_ORIGIN}/api/v1/organizations/org1/pages/page1`;
  const FRESH = `${PAGE}?fresh=1`;
  let body = 'old';
  let online = true;
  let router: Router;

  beforeEach(() => {
    vi.stubGlobal('location', new URL(`${APP_ORIGIN}/`));
    vi.stubGlobal('caches', createCacheStorage());
    vi.stubGlobal(
      'ExtendableEvent',
      class extends Event {
        waitUntil(): void {}
      }
    );
    body = 'old';
    online = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (!online) throw new TypeError('Failed to fetch');
        return new Response(body);
      })
    );
    // As generateSW builds them, in order, from the same options
    router = new Router();
    for (const entry of buildRuntimeCaching(undefined)) {
      const Strategy = { StaleWhileRevalidate, NetworkFirst, CacheFirst }[
        entry.handler as 'StaleWhileRevalidate' | 'NetworkFirst' | 'CacheFirst'
      ];
      router.registerRoute(
        new RegExpRoute(
          entry.urlPattern as RegExp,
          new Strategy({
            cacheName: entry.options!.cacheName,
            plugins: entry.options!.plugins ?? [],
          })
        )
      );
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function read(href: string): Promise<string> {
    const request = new Request(href);
    const event = Object.assign(new ExtendableEvent('fetch'), { request }) as FetchEvent;
    const text = await (await router.handleRequest({ request, event })!).text();
    // Let the cache write settle
    await new Promise((r) => setTimeout(r, 0));
    return text;
  }

  it('answers a fresh read from the network, not with the cached page', async () => {
    await read(PAGE);
    body = 'new';
    // Any other read gets the cached page first
    expect(await read(PAGE)).toBe('old');
    body = 'newest';

    expect(await read(FRESH)).toBe('newest');
  });

  it('keeps the cached page for opening offline, as the fresh read left it', async () => {
    await read(PAGE);
    body = 'new';
    await read(FRESH);
    online = false;

    expect(await read(FRESH)).toBe('new');
    expect(await read(PAGE)).toBe('new');
  });

  it('opens a page offline that no fresh read has asked for', async () => {
    await read(PAGE);
    online = false;

    expect(await read(FRESH)).toBe('old');
  });
});

describe('api-cache route when the network is down', () => {
  beforeEach(() => {
    vi.stubGlobal('location', new URL(`${APP_ORIGIN}/`));
    vi.stubGlobal('caches', createCacheStorage());
    // Workbox asserts the event is an ExtendableEvent in development builds.
    vi.stubGlobal(
      'ExtendableEvent',
      class extends Event {
        waitUntil(): void {}
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves the cached GET after the network fails', async () => {
    const entry = buildRuntimeCaching(undefined).find((e) => e.options?.cacheName === 'api-cache');
    if (!entry || !(entry.urlPattern instanceof RegExp)) throw new Error('api-cache missing');

    const router = new Router();
    router.registerRoute(
      new RegExpRoute(entry.urlPattern, new NetworkFirst({ cacheName: 'api-cache' }))
    );

    const href = `${APP_ORIGIN}/api/v1/organizations/org1/pages`;
    const body = JSON.stringify({ success: true, data: { pages: [] } });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
      );
    vi.stubGlobal('fetch', fetchMock);

    const ExtendableEventCtor = (globalThis as unknown as { ExtendableEvent: typeof Event })
      .ExtendableEvent;
    const event = (request: Request) =>
      Object.assign(new ExtendableEventCtor('fetch'), { request }) as unknown as FetchEvent;

    const online = router.handleRequest({
      request: new Request(href),
      event: event(new Request(href)),
    });
    expect(online).toBeDefined();
    expect(await (await online!).text()).toBe(body);
    // Let the cache write settle.
    await new Promise((r) => setTimeout(r, 0));

    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const offline = router.handleRequest({
      request: new Request(href),
      event: event(new Request(href)),
    });
    expect(await (await offline!).text()).toBe(body);
  });
});

describe('uploads-cache key', () => {
  const FILE = `${APP_ORIGIN}/uploads/org1/file.png`;

  function cacheKey(apiUrl: string | undefined, href: string): Promise<string> {
    const entry = buildRuntimeCaching(apiUrl).find((e) => e.options?.cacheName === 'uploads-cache');
    const plugin = entry?.options?.plugins?.find((p) => p.cacheKeyWillBeUsed);
    if (!plugin?.cacheKeyWillBeUsed) throw new Error('uploads-cache has no cache key plugin');
    return plugin.cacheKeyWillBeUsed({
      request: new Request(href),
      mode: 'read',
    } as Parameters<NonNullable<typeof plugin.cacheKeyWillBeUsed>>[0]) as Promise<string>;
  }

  it.each([undefined, 'https://api.example.com/api/v1'])(
    'never holds the signature of a signed URL (API %s)',
    async (apiUrl) => {
      expect(await cacheKey(apiUrl, `${FILE}?exp=1796700000&sig=abc_DEF-123`)).toBe(FILE);
      expect(await cacheKey(apiUrl, `${FILE}?sig=abc&exp=1&v=2`)).toBe(`${FILE}?v=2`);
      expect(await cacheKey(apiUrl, FILE)).toBe(FILE);
    }
  );

  describe('through the generated route', () => {
    let body = 'image';
    let online = true;
    let router: Router;

    beforeEach(() => {
      vi.stubGlobal('location', new URL(`${APP_ORIGIN}/`));
      vi.stubGlobal('caches', createCacheStorage());
      vi.stubGlobal(
        'ExtendableEvent',
        class extends Event {
          waitUntil(): void {}
        }
      );
      body = 'image';
      online = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          if (!online) throw new TypeError('Failed to fetch');
          return new Response(body);
        })
      );
      const entry = buildRuntimeCaching(undefined).find(
        (e) => e.options?.cacheName === 'uploads-cache'
      );
      router = new Router();
      router.registerRoute(
        new RegExpRoute(
          entry!.urlPattern as RegExp,
          new CacheFirst({ cacheName: 'uploads-cache', plugins: entry!.options!.plugins ?? [] })
        )
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function read(href: string): Promise<string> {
      const request = new Request(href);
      const event = Object.assign(new ExtendableEvent('fetch'), { request }) as FetchEvent;
      const text = await (await router.handleRequest({ request, event })!).text();
      await new Promise((r) => setTimeout(r, 0));
      return text;
    }

    it('opens an image offline that was read with another signature', async () => {
      await read(`${FILE}?exp=1&sig=first`);
      online = false;

      expect(await read(`${FILE}?exp=2&sig=second`)).toBe('image');
      expect(await read(FILE)).toBe('image');
    });
  });
});
