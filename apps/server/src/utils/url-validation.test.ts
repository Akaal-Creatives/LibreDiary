import { describe, it, expect, vi, beforeEach } from 'vitest';

const { resolve4, resolve6 } = vi.hoisted(() => ({ resolve4: vi.fn(), resolve6: vi.fn() }));
vi.mock('node:dns/promises', () => ({ default: { resolve4, resolve6 } }));

import { isPublicAddress, validateWebhookUrl } from './url-validation.js';

describe('isPublicAddress', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:8.8.8.8',
    '64:ff9b::7f00:1',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '3fff::1',
    'not-an-address',
    '',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.0.1',
    '172.32.0.1',
    '198.17.0.1',
    '198.20.0.1',
    '223.255.255.255',
    '2606:4700:4700::1111',
    '2a00:1450:4009::200e',
  ])('accepts %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe('validateWebhookUrl', () => {
  beforeEach(() => {
    resolve4.mockReset().mockResolvedValue([]);
    resolve6.mockReset().mockResolvedValue([]);
  });

  it.each([
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fd12::1]/',
  ])('refuses the address in %s', async (url) => {
    expect(await validateWebhookUrl(url)).toEqual({
      valid: false,
      reason: 'URL must not target private or internal IP addresses',
    });
    expect(resolve4).not.toHaveBeenCalled();
  });

  it.each(['http://8.8.8.8/', 'https://[2606:4700:4700::1111]/'])('accepts %s', async (url) => {
    expect(await validateWebhookUrl(url)).toEqual({ valid: true });
  });

  it('refuses a name when one of its addresses is internal', async () => {
    resolve4.mockResolvedValue(['8.8.8.8']);
    resolve6.mockResolvedValue(['fd12::1']);
    expect((await validateWebhookUrl('https://hooks.example/')).valid).toBe(false);
  });

  it('accepts a name with public addresses only', async () => {
    resolve4.mockResolvedValue(['8.8.8.8']);
    expect(await validateWebhookUrl('https://hooks.example/')).toEqual({ valid: true });
  });

  it.each(['ftp://hooks.example/', 'http://localhost/', 'nonsense', 'https://unknown.example/'])(
    'refuses %s',
    async (url) => {
      expect((await validateWebhookUrl(url)).valid).toBe(false);
    }
  );
});
