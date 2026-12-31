import type * as DnsModule from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as UrlValidation from '../../../utils/url-validation.js';

// "hooks.test" is public for the first check. `connectTo` is its address at connection time.
const net = vi.hoisted(() => ({ connectTo: '127.0.0.1', loopbackIsPublic: true }));

vi.mock('node:dns/promises', () => ({
  default: { resolve4: async () => ['8.8.8.8'], resolve6: async () => [] },
}));
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof DnsModule>();
  const lookup = (
    _name: string,
    _options: unknown,
    done: (error: null, addresses: { address: string; family: number }[]) => void
  ) => done(null, [{ address: net.connectTo, family: 4 }]);
  return { ...actual, lookup, default: { ...actual, lookup } };
});
vi.mock('../../../utils/url-validation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UrlValidation>();
  return {
    ...actual,
    // The test servers listen on loopback
    isPublicAddress: (address: string) =>
      (net.loopbackIsPublic && address === '127.0.0.1') || actual.isPublicAddress(address),
  };
});

const { delivery, update } = vi.hoisted(() => ({
  delivery: {
    id: 'del-1',
    event: 'page.created',
    payload: { a: 1 },
    attempts: 2,
    webhook: { url: '', secret: 'whsec_test' },
  },
  update: vi.fn(),
}));
vi.mock('../../../lib/prisma.js', () => ({
  prisma: { webhookDelivery: { findUnique: async () => delivery, update } },
}));

import { postWebhook } from '../webhook-request.js';
import { executeDelivery } from '../webhook-delivery.service.js';

const servers: http.Server[] = [];

async function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const send = (port: number, timeoutMs?: number) =>
  postWebhook(`http://hooks.test:${port}/hook?x=1`, { 'X-Test': 'yes' }, '{"a":"é"}', timeoutMs);

beforeEach(() => {
  net.connectTo = '127.0.0.1';
  net.loopbackIsPublic = true;
  update.mockReset().mockResolvedValue({});
});

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe('postWebhook', () => {
  it('sends the body and headers, and returns the reply', async () => {
    let seen: unknown;
    const port = await listen((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        seen = [request.method, request.url, request.headers['x-test'], request.headers.host];
        response.writeHead(201).end(Buffer.concat(chunks));
      });
    });

    expect(await send(port)).toEqual({ status: 201, body: '{"a":"é"}' });
    expect(seen).toEqual(['POST', '/hook?x=1', 'yes', `hooks.test:${port}`]);
  });

  it('does not connect when the name has an internal address at connection time', async () => {
    net.loopbackIsPublic = false;
    const reached = vi.fn();
    const port = await listen((_request, response) => {
      reached();
      response.end('INTERNAL');
    });

    await expect(send(port)).rejects.toThrow('private or internal');
    expect(reached).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]'])(
    'does not connect to the address %s',
    async (host) => {
      net.loopbackIsPublic = false;
      const reached = vi.fn();
      const port = await listen((_request, response) => {
        reached();
        response.end('INTERNAL');
      });

      await expect(postWebhook(`http://${host}:${port}/`, {}, '{}')).rejects.toThrow(
        'private or internal'
      );
      expect(reached).not.toHaveBeenCalled();
    }
  );

  it.each([22, 25, 587, 6667])('refuses port %i', async (port) => {
    await expect(send(port)).rejects.toThrow('port');
  });

  it('stops reading a reply that does not end', async () => {
    let sent = 0;
    const port = await listen((_request, response) => {
      const chunk = Buffer.alloc(64 * 1024, 'a');
      const write = () => {
        while (!response.destroyed) {
          sent += chunk.length;
          if (!response.write(chunk)) return;
        }
      };
      response.on('drain', write);
      write();
    });

    const reply = await send(port);
    expect(reply.status).toBe(200);
    expect(reply.body.length).toBeLessThan(5000);
    expect(sent).toBeLessThan(50 * 1024 * 1024);
  });

  it('keeps the status when the body stops half way', async () => {
    const port = await listen((_request, response) => {
      response.writeHead(200);
      response.write('part');
    });

    expect(await send(port, 300)).toEqual({ status: 200, body: 'part' });
  });

  it('fails when no reply comes in time', async () => {
    const port = await listen(() => {});
    await expect(send(port, 200)).rejects.toThrow('no reply');
  });
});

describe('executeDelivery over the network', () => {
  it.each([301, 302, 303, 307, 308])('does not follow a %i redirect', async (status) => {
    const reached = vi.fn();
    const inner = await listen((_request, response) => {
      reached();
      response.end('INTERNAL');
    });
    const outer = await listen((_request, response) => {
      response.writeHead(status, { Location: `http://127.0.0.1:${inner}/` }).end('moved');
    });
    delivery.webhook.url = `http://hooks.test:${outer}/`;

    await executeDelivery('del-1');

    expect(reached).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'del-1' },
      data: expect.objectContaining({
        status: 'FAILED',
        statusCode: status,
        responseBody: expect.stringContaining('redirect'),
      }),
    });
  });

  it('records a delivery that was refused at connection time', async () => {
    net.loopbackIsPublic = false;
    const reached = vi.fn();
    const port = await listen((_request, response) => {
      reached();
      response.end('INTERNAL');
    });
    delivery.webhook.url = `http://hooks.test:${port}/`;

    await executeDelivery('del-1');

    expect(reached).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'del-1' },
      data: expect.objectContaining({ status: 'FAILED', statusCode: null }),
    });
  });
});
