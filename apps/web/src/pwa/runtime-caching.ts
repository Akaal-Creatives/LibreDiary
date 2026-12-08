import type { RuntimeCaching } from 'workbox-build';

const DEFAULT_API_BASE = '/api/v1';

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Workbox tests a RegExp route against the full `url.href`. For a cross-origin
 * request it also requires the match to start at index 0.
 *
 * - Cross-origin API (absolute VITE_API_URL): anchor on the API origin, so the
 *   match starts at index 0 and no other origin can match.
 * - Same-origin API (relative base): match from "://host" onwards. The match
 *   index is then greater than 0, so Workbox accepts it for same-origin
 *   requests only and refuses the same path on any other origin.
 */
function resolveOriginPrefix(apiUrl: string | undefined): {
  origin: string;
  apiPath: string;
  sameOrigin: boolean;
} {
  const base = apiUrl && apiUrl.length > 0 ? apiUrl : DEFAULT_API_BASE;

  if (base.startsWith('/')) {
    return {
      origin: '://[^/]+',
      apiPath: escapeRegExp(trimTrailingSlashes(base)),
      sameOrigin: true,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error(`VITE_API_URL must be an absolute http(s) URL or a path: "${base}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`VITE_API_URL must use http or https: "${base}"`);
  }
  return {
    origin: `^${escapeRegExp(parsed.origin)}`,
    apiPath: escapeRegExp(trimTrailingSlashes(parsed.pathname)),
    sameOrigin: false,
  };
}

/**
 * Runtime caching routes for the generated service worker.
 *
 * Only organisation-scoped API GETs are cached. Auth, encryption, admin and
 * backup endpoints are never cached: they carry session or key material. Nor is
 * the state of a page or of a version (/yjs-state, /content-state): the server sends it decrypted. Workbox does
 * not obey Cache-Control: no-store, so only these patterns keep it out.
 */
export function buildRuntimeCaching(apiUrl: string | undefined): RuntimeCaching[] {
  const { origin, apiPath, sameOrigin } = resolveOriginPrefix(apiUrl);
  const orgPrefix = `${origin}${apiPath}/organizations/[^/?#]+`;

  const neverCached =
    '(?!/backups(?:[/?#]|$)|/pages/[^/?#]+/(?:versions/[^/?#]+/)?(?:yjs-state|content-state)(?:[/?#]|$))';

  return [
    // A read that must show the page as it is now (`?fresh=1`): network first,
    // in the same cache entry as the other reads, so that the page still opens
    // offline. Nothing is deleted before the answer is there.
    {
      urlPattern: new RegExp(`${orgPrefix}/pages/[^/?#]+\\?fresh=1$`),
      handler: 'NetworkFirst',
      options: {
        cacheName: 'page-content',
        networkTimeoutSeconds: 5,
        plugins: [
          {
            // The build copies this function into the service worker: it can use
            // nothing from outside itself
            cacheKeyWillBeUsed: async ({ request }: { request: Request }) =>
              request.url.replace('?fresh=1', ''),
          },
        ],
        expiration: { maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 },
      },
    },
    {
      urlPattern: new RegExp(`${orgPrefix}/pages/[^/?#]+$`),
      handler: 'StaleWhileRevalidate',
      options: {
        cacheName: 'page-content',
        expiration: { maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 },
      },
    },
    {
      urlPattern: new RegExp(`${orgPrefix}${neverCached}(?:[/?].*)?$`),
      handler: 'NetworkFirst',
      options: {
        cacheName: 'api-cache',
        networkTimeoutSeconds: 5,
        expiration: { maxEntries: 200, maxAgeSeconds: 24 * 60 * 60 },
      },
    },
    {
      urlPattern: new RegExp(`${origin}/uploads/`),
      // A same-origin upload has a real status. A cross-origin <img> gets an opaque response
      // (status 0), which may be a refusal: it is never kept, and the cached copy is checked
      // again on each read, so an image stops working when the reader loses access.
      handler: sameOrigin ? 'CacheFirst' : 'StaleWhileRevalidate',
      options: {
        cacheName: 'uploads-cache',
        expiration: { maxEntries: 100, maxAgeSeconds: 30 * 24 * 60 * 60 },
        cacheableResponse: { statuses: [200] },
        plugins: [
          {
            // A public page gets signed upload URLs (?exp=&sig=) that change. Keep one entry
            // for each file and never store a signature. The build copies this function into
            // the service worker: it can use nothing from outside itself.
            cacheKeyWillBeUsed: async ({ request }: { request: Request }) => {
              const url = new URL(request.url);
              url.searchParams.delete('exp');
              url.searchParams.delete('sig');
              return url.href;
            },
          },
        ],
      },
    },
    {
      urlPattern: /\.(?:js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/,
      handler: 'CacheFirst',
      options: {
        cacheName: 'static-assets',
        expiration: { maxEntries: 200, maxAgeSeconds: 30 * 24 * 60 * 60 },
      },
    },
  ];
}

/** Runtime caches that hold user data. The Workbox precache is not one of them. */
export const USER_DATA_CACHES = ['page-content', 'api-cache', 'uploads-cache'] as const;
