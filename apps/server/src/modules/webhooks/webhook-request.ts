/**
 * The HTTP request of a webhook delivery. A member chooses the address, so this must reach
 * public addresses only.
 *
 * Not `fetch`: it looks the name up again after the check, and gives no way to look at the
 * address that it connects to. `node:http` does, and does not follow redirects.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import {
  PRIVATE_ADDRESS_REASON,
  PRIVATE_RESOLVED_REASON,
  hostOf,
  isPublicAddress,
} from '../../utils/url-validation.js';

const TIMEOUT_MS = 10_000;

/** Enough for the 1,000 characters that a delivery keeps */
const MAX_REPLY_BYTES = 4096;

/** The ports that `fetch` refuses (Fetch standard, "bad port"): mail and other services */
const REFUSED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

export interface WebhookReply {
  status: number;
  /** The start of the reply, or nothing for a redirect */
  body: string;
}

/** The socket connects to the addresses that this returns, so a name cannot change after it. */
const lookupPublic: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '');
    const [first] = addresses;
    if (!first || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(new Error(PRIVATE_RESOLVED_REASON), '');
    }
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

async function readStart(response: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= MAX_REPLY_BYTES) break;
    }
  } catch {
    // The receiver answered with a status. A body that breaks off does not change it
  }
  return Buffer.concat(chunks).subarray(0, MAX_REPLY_BYTES).toString('utf8');
}

/**
 * POST to a webhook address. Does not follow redirects.
 *
 * @throws When the address is not public, the port is refused, the connection fails, or no
 *   reply comes in time
 */
export async function postWebhook(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs = TIMEOUT_MS
): Promise<WebhookReply> {
  const target = new URL(url);
  if (REFUSED_PORTS.has(Number(target.port))) {
    throw new Error(`Webhooks cannot use port ${target.port}`);
  }
  // A socket does not look up a host that is an address already
  const host = hostOf(target);
  if (isIP(host) && !isPublicAddress(host)) throw new Error(PRIVATE_ADDRESS_REASON);

  const signal = AbortSignal.timeout(timeoutMs);
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const { request } = target.protocol === 'https:' ? https : http;
    request(
      target,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        lookup: lookupPublic,
        // No shared agent: a kept connection would skip the lookup
        agent: false,
        signal,
      },
      resolve
    )
      .on('error', (error) =>
        reject(signal.aborted ? new Error(`There was no reply in ${timeoutMs / 1000} s`) : error)
      )
      .end(body);
  });

  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    response.destroy();
    return { status, body: '' };
  }
  return { status, body: await readStart(response) };
}
