import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RegExpRoute, Router } from 'workbox-routing';
import { NetworkFirst } from 'workbox-strategies';
import { buildRuntimeCaching } from '../runtime-caching';
import { createCacheStorage } from '@/test/cache-storage';

const APP_ORIGIN = 'https://app.example.com';

function routeFor(apiUrl: string | undefined, cacheName: string): RegExpRoute {
  const entry = buildRuntimeCaching(apiUrl).find((e) => e.options?.cacheName === cacheName);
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

    it('keeps the opaque responses of cross-origin images, so viewed images work offline', () => {
      const entry = buildRuntimeCaching(API).find((e) => e.options?.cacheName === 'uploads-cache');
      expect(entry?.options?.cacheableResponse?.statuses).toEqual([0, 200]);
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
