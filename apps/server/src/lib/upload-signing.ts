import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { env } from '../config/index.js';

/**
 * Signed URLs for local uploads. A public or shared page carries its images as
 * `/uploads/<orgId>/<file>?exp=<unix seconds>&sig=<base64url HMAC>`, so a reader with
 * no session can load them until `exp`. Only the server signs, and only for the
 * organisation of the page that it serves.
 */

const KEY_INFO = 'librediary:upload-url:v1';
const EXP_PATTERN = /^[1-9][0-9]{0,11}$/;

let signingKey: Buffer | undefined;

/** A key of its own, derived from APP_SECRET. Read on first use, so tests can mock env. */
function key(): Buffer {
  signingKey ??= Buffer.from(hkdfSync('sha256', env.APP_SECRET, '', KEY_INFO, 32));
  return signingKey;
}

function mac(uploadPath: string, exp: string): string {
  return createHmac('sha256', key()).update(`${uploadPath}\n${exp}`).digest('base64url');
}

/**
 * Sign `<orgId>/<file>`. The expiry is rounded up to the next TTL/2 boundary, so every
 * reader in the same window gets the same URL and a URL lives 1 to 1.5 TTLs.
 */
export function signUploadPath(
  uploadPath: string,
  nowMs: number = Date.now()
): { exp: number; sig: string } {
  const ttl = env.UPLOAD_URL_TTL_SECONDS;
  const step = Math.max(1, Math.floor(ttl / 2));
  const exp = Math.ceil((Math.floor(nowMs / 1000) + ttl) / step) * step;
  return { exp, sig: mac(uploadPath, String(exp)) };
}

/**
 * True only for a signature of this exact path that has not expired. Query values come
 * straight from the request: anything that is not one plain string is refused.
 */
export function verifyUploadSig(
  uploadPath: string,
  exp: unknown,
  sig: unknown,
  nowMs: number = Date.now()
): boolean {
  if (typeof exp !== 'string' || typeof sig !== 'string') return false;
  if (!EXP_PATTERN.test(exp) || Number(exp) * 1000 <= nowMs) return false;

  const expected = Buffer.from(mac(uploadPath, exp));
  const given = Buffer.from(sig);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
