import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';

const { SECRET } = vi.hoisted(() => ({
  SECRET: 'upload-signing-test-secret-of-at-least-32-chars',
}));

vi.mock('../../config/index.js', () => ({
  env: { APP_SECRET: SECRET, UPLOAD_URL_TTL_SECONDS: 3600 },
}));

import { signUploadPath, verifyUploadSig } from '../upload-signing.js';

const PATH = 'org-1/0b1c2d3e-aaaa-bbbb-cccc-1234567890ab.png';
// Not on a window boundary, so a minute later falls in the same window
const NOW = Date.UTC(2026, 11, 8, 10, 5, 0);

describe('signUploadPath', () => {
  it('gives an expiry between one TTL and one and a half TTLs ahead, on a TTL/2 boundary', () => {
    const { exp } = signUploadPath(PATH, NOW);
    const nowSeconds = NOW / 1000;

    expect(exp - nowSeconds).toBeGreaterThanOrEqual(3600);
    expect(exp - nowSeconds).toBeLessThanOrEqual(5400);
    expect(exp % 1800).toBe(0);
  });

  it('gives the same URL to readers in the same window, so caches can share it', () => {
    expect(signUploadPath(PATH, NOW)).toEqual(signUploadPath(PATH, NOW + 60_000));
  });

  it('uses a stable key that is derived from APP_SECRET, not APP_SECRET itself', () => {
    const { exp, sig } = signUploadPath(PATH, NOW);
    const withAppSecret = createHmac('sha256', SECRET)
      .update(`${PATH}\n${exp}`)
      .digest('base64url');

    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sig).not.toBe(withAppSecret);
  });
});

describe('verifyUploadSig', () => {
  it('accepts its own signature before the expiry', () => {
    const { exp, sig } = signUploadPath(PATH, NOW);

    expect(verifyUploadSig(PATH, String(exp), sig, NOW)).toBe(true);
  });

  it('refuses an expired signature', () => {
    const { exp, sig } = signUploadPath(PATH, NOW);

    expect(verifyUploadSig(PATH, String(exp), sig, exp * 1000)).toBe(false);
    expect(verifyUploadSig(PATH, String(exp), sig, exp * 1000 + 1)).toBe(false);
  });

  it('refuses a signature for another file or another organisation', () => {
    const { exp, sig } = signUploadPath(PATH, NOW);

    expect(verifyUploadSig('org-1/other.png', String(exp), sig, NOW)).toBe(false);
    expect(verifyUploadSig(`org-2/${PATH.split('/')[1]}`, String(exp), sig, NOW)).toBe(false);
  });

  it('refuses a signature made with another key', () => {
    const { exp } = signUploadPath(PATH, NOW);
    const forged = createHmac('sha256', 'another-key')
      .update(`${PATH}\n${exp}`)
      .digest('base64url');

    expect(verifyUploadSig(PATH, String(exp), forged, NOW)).toBe(false);
  });

  it('refuses a changed expiry', () => {
    const { exp, sig } = signUploadPath(PATH, NOW);

    expect(verifyUploadSig(PATH, String(exp + 1800), sig, NOW)).toBe(false);
    expect(verifyUploadSig(PATH, `0${exp}`, sig, NOW)).toBe(false);
  });

  it.each([
    ['no expiry', undefined, 'sig'],
    ['no signature', '9999999999', undefined],
    ['an expiry that is not digits', '1e10', 'sig'],
    ['a negative expiry', '-1', 'sig'],
    ['a repeated expiry', ['9999999999', '9999999999'], 'sig'],
    ['a repeated signature', '9999999999', ['a', 'b']],
    ['a short signature', '9999999999', 'abc'],
  ])('refuses %s without throwing', (_name, exp, sig) => {
    expect(verifyUploadSig(PATH, exp, sig, NOW)).toBe(false);
  });
});
