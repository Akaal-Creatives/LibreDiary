import { URL } from 'node:url';
import { BlockList, isIP } from 'node:net';
import dns from 'node:dns/promises';

/**
 * Validates that a webhook URL is safe to make requests to.
 * Blocks private/internal network addresses to prevent SSRF attacks.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal', // GCP metadata
  'kubernetes.default.svc', // Kubernetes
]);

export const PRIVATE_ADDRESS_REASON = 'URL must not target private or internal IP addresses';
export const PRIVATE_RESOLVED_REASON = 'URL must not resolve to private or internal IP addresses';

/** The IPv4 ranges that are not public (IANA special-purpose registry, multicast, reserved) */
const NOT_PUBLIC_IPV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // Shared address space, also used by Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // Link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NOT_PUBLIC_IPV4.addSubnet(network, prefix, 'ipv4');
}

/** All public IPv6 addresses are in this range. Loopback, local and IPv4-mapped ones are not */
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

/** The parts of the global range that are not public, or that carry an IPv4 address */
const NOT_PUBLIC_IPV6 = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  NOT_PUBLIC_IPV6.addSubnet(network, prefix, 'ipv6');
}

/** True only for an IP address on the public internet. Anything else is refused. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !NOT_PUBLIC_IPV4.check(address, 'ipv4');
    case 6:
      return GLOBAL_IPV6.check(address, 'ipv6') && !NOT_PUBLIC_IPV6.check(address, 'ipv6');
    default:
      return false;
  }
}

/** The host of a URL, without the brackets of an IPv6 address */
export function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

export interface UrlValidationResult {
  valid: boolean;
  reason?: string;
}

/**
 * Validate a webhook URL to prevent SSRF.
 *
 * Checks:
 * 1. Must be http or https
 * 2. Must not target a blocked hostname
 * 3. Every resolved IP must be public
 *
 * This gives an early answer. The name can have another address later, so the delivery
 * checks again when it connects: see webhook-request.ts.
 */
export async function validateWebhookUrl(url: string): Promise<UrlValidationResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, reason: 'Invalid URL format' };
  }

  // Must be http(s)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'URL must use http or https protocol' };
  }

  // Block known internal hostnames
  const hostname = hostOf(parsed);
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return { valid: false, reason: 'URL must not target internal hostnames' };
  }

  // If the hostname is already an IP, check it directly
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      return { valid: false, reason: PRIVATE_ADDRESS_REASON };
    }
    return { valid: true };
  }

  // Resolve the hostname to IP addresses and check each one
  try {
    const addresses = await dns.resolve4(hostname).catch(() => [] as string[]);
    const addresses6 = await dns.resolve6(hostname).catch(() => [] as string[]);
    const allAddresses = [...addresses, ...addresses6];

    if (allAddresses.length === 0) {
      return { valid: false, reason: 'URL hostname could not be resolved' };
    }

    for (const addr of allAddresses) {
      if (!isPublicAddress(addr)) {
        return { valid: false, reason: PRIVATE_RESOLVED_REASON };
      }
    }
  } catch {
    return { valid: false, reason: 'URL hostname could not be resolved' };
  }

  return { valid: true };
}
