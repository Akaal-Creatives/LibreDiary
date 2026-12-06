import fp from 'fastify-plugin';
import websocket from '@fastify/websocket';
import type { FastifyPluginAsync } from 'fastify';
import { env } from '../config/index.js';

/**
 * WebSocket plugin for real-time collaboration
 * Enables WebSocket support in Fastify for Hocuspocus integration
 */
const websocketPlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(websocket, {
    options: {
      // A sync message carries a whole state: the limit comes from the config, which checks
      // that it holds the largest state of an adoption
      maxPayload: env.WEBSOCKET_MAX_PAYLOAD_BYTES,
      clientTracking: true,
    },
  });
};

export default fp(websocketPlugin, {
  name: 'websocket-plugin',
});
