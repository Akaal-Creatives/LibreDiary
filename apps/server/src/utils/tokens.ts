import { randomBytes, createHash, createHmac, timingSafeEqual } from 'crypto';

/**
 * Generate a cryptographically secure random token
 * @param length - Length in bytes (will be hex-encoded, so output is 2x length)
 */
export function generateToken(length = 32): string {
  return randomBytes(length).toString('hex');
}

/**
 * Generate a secure session token
 */
export function generateSessionToken(): string {
  return generateToken(32);
}

/**
 * Generate a verification/reset token (URL-safe)
 */
export function generateVerificationToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Generate an invite token (shorter, URL-safe)
 */
export function generateInviteToken(): string {
  return randomBytes(16).toString('base64url');
}

/**
 * Hash a token for storage (one-way)
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Calculate expiration date from now
 * @param ms - Milliseconds from now
 */
export function expiresIn(ms: number): Date {
  return new Date(Date.now() + ms);
}

/**
 * Check if a date is expired
 */
export function isExpired(date: Date): boolean {
  return new Date() > date;
}

/**
 * Generate a 6-digit numeric OTP code and its SHA-256 hash.
 * The hash is stored server-side; the plaintext code is sent via email.
 */
export function generateOtp(): { code: string; hash: string } {
  // Rejection sampling to avoid modulo bias (CodeQL #27)
  const limit = 1_000_000;
  const maxUnbiased = Math.floor(0x100000000 / limit) * limit;
  let num: number;
  do {
    num = randomBytes(4).readUInt32BE(0);
  } while (num >= maxUnbiased);
  const code = (num % limit).toString().padStart(6, '0');
  return { code, hash: hashToken(code) };
}

// Common expiration times
export const EXPIRATION = {
  SESSION: 7 * 24 * 60 * 60 * 1000, // 7 days
  EMAIL_VERIFICATION: 24 * 60 * 60 * 1000, // 24 hours
  PASSWORD_RESET: 60 * 60 * 1000, // 1 hour
  INVITE: 7 * 24 * 60 * 60 * 1000, // 7 days
  WS_TOKEN: 5 * 60 * 1000, // 5 minutes - short-lived for WebSocket auth
  OTP: 10 * 60 * 1000, // 10 minutes
  ENCRYPTION_GRACE_PERIOD: 7 * 24 * 60 * 60 * 1000, // 7 days
} as const;

/**
 * Sign the payload of a WebSocket token. The label keeps these signatures apart from
 * every other HMAC made with the same secret, such as the Yjs encryption keys.
 */
function signWsPayload(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`librediary:ws-token:${payload}`).digest('base64url');
}

/**
 * Generate a WebSocket authentication token
 * This is a signed token containing userId and expiration
 */
export function generateWsToken(userId: string, secret: string): string {
  const expiresAt = Date.now() + EXPIRATION.WS_TOKEN;
  const payload = `${userId}:${expiresAt}`;
  return Buffer.from(`${payload}:${signWsPayload(payload, secret)}`).toString('base64url');
}

/**
 * Validate and decode a WebSocket token
 * Returns userId if valid, null if invalid or expired
 */
export function validateWsToken(token: string, secret: string): string | null {
  const parts = Buffer.from(token, 'base64url').toString('utf-8').split(':');
  if (parts.length !== 3) return null;

  const [userId, expiresAt, signature] = parts;
  if (!userId || !expiresAt || !signature) return null;
  if (!/^\d+$/.test(expiresAt) || Date.now() > Number(expiresAt)) return null;

  const expected = Buffer.from(signWsPayload(`${userId}:${expiresAt}`, secret));
  const given = Buffer.from(signature);
  // timingSafeEqual throws when the lengths differ
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  return userId;
}
