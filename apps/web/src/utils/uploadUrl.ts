/**
 * Resolves a relative upload path (e.g. /uploads/orgId/file.png) to an
 * absolute URL using the API server origin. In same-origin deployments
 * this returns the path unchanged; in cross-origin deployments it
 * prefixes with the API domain.
 */
export function resolveUploadUrl(path: string | null | undefined): string {
  if (!path) return '';
  if (path.startsWith('http://') || path.startsWith('https://')) return path;

  const apiUrl = import.meta.env.VITE_API_URL || '/api/v1';

  try {
    const url = new URL(apiUrl, window.location.origin);

    // Same origin — return path as-is
    if (url.origin === window.location.origin) return path;

    // Cross-origin — prefix with API origin
    return `${url.origin}${path}`;
  } catch {
    return path;
  }
}

const UPLOAD_PATH = /^\/uploads\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)?$/;

/**
 * The workspace and path of an upload URL, or null for any other URL. A page keeps
 * the host that it was written on, so the host does not count: read the path from
 * this server, and never send a request with credentials to the host in the URL.
 */
export function parseUploadUrl(
  src: string | null | undefined
): { orgId: string; path: string } | null {
  if (!src || !URL.canParse(src, window.location.origin)) return null;
  const { pathname, protocol } = new URL(src, window.location.origin);
  const match = protocol.startsWith('http') ? UPLOAD_PATH.exec(pathname) : null;
  return match ? { orgId: match[1]!, path: pathname } : null;
}
