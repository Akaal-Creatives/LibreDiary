import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { IncomingMessage } from '@hocuspocus/server';
import { getHocuspocusServer, parseDocumentName } from './hocuspocus.js';
import { isAllowedWebSocketOrigin } from '../../plugins/cors.js';
import { logger } from '../../lib/logger.js';

/** The payload shapes the `ws` library can emit. */
type SocketData = Buffer | ArrayBuffer | Buffer[];

function toUint8Array(data: SocketData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
}

/**
 * Whether a message is for a document with the two-part name (orgId/pageId) of
 * a released web app. Such an app replaces the page with an error on any
 * answer, so it gets none: the message is dropped before Hocuspocus, which
 * would queue it. A message that cannot be read is left to Hocuspocus, which
 * closes the socket.
 */
function isForTwoPartName(data: Uint8Array): boolean {
  try {
    // A message starts with the document name, and may add "\0" and a session id
    const [name = ''] = new IncomingMessage(data).readVarString().split('\0', 1);
    const parsed = parseDocumentName(name);
    return !!parsed && !parsed.lineage;
  } catch {
    return false;
  }
}

/** Refuse the upgrade of a page of another site, before the socket opens. */
async function checkOrigin(request: FastifyRequest, reply: FastifyReply) {
  const { origin } = request.headers;
  if (isAllowedWebSocketOrigin(origin, request.host)) return;
  logger.warn('[collaboration] refused a WebSocket from origin %s', origin);
  return reply.code(403).send();
}

/**
 * WebSocket routes for real-time collaboration
 * Handles Hocuspocus connections for Yjs document sync
 */
const collaborationRoutes: FastifyPluginAsync = async (fastify) => {
  // Get the Hocuspocus server instance
  const hocuspocus = getHocuspocusServer();

  /**
   * WebSocket endpoint for collaboration
   * URL format: /collaboration/:orgId/:pageId
   *
   * The URL grants nothing. Each document is named in the client's messages
   * (orgId/pageId) and authorised in the onAuthenticate hook, with the token
   * the client sends or the session cookie of the upgrade request.
   */
  fastify.get(
    '/:orgId/:pageId',
    { websocket: true, preValidation: checkOrigin },
    (socket, request) => {
      // v4 types handleConnection with web-standard Request; cast from Node.js IncomingMessage
      const connection = hocuspocus.handleConnection(socket, request.raw as unknown as Request);

      // Hocuspocus does not listen to the socket itself: forward its events.
      // Attach before any await, or the first messages are lost.
      socket.on('message', (data: SocketData) => {
        const message = toUint8Array(data);
        if (!isForTwoPartName(message)) connection.handleMessage(message);
      });
      socket.on('pong', () => connection.touch());
      socket.on('close', (code: number, reason: Buffer) => {
        connection.handleClose({ code, reason: reason.toString() });
      });
    }
  );
};

export default collaborationRoutes;
