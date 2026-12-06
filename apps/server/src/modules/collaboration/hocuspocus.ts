import { Hocuspocus, type Document } from '@hocuspocus/server';
import * as Y from 'yjs';
import * as collaborationService from './collaboration.service.js';
import { getSessionByToken } from '../../services/session.service.js';
import { validateWsToken } from '../../utils/tokens.js';
import { env } from '../../config/index.js';
import { yjsDocToText } from '../../utils/yjs-to-text.js';
import { prisma } from '../../lib/prisma.js';
import { indexPage } from '../search/meilisearch.service.js';
import { logger } from '../../lib/logger.js';
import { encryptYjsState, decryptYjsState, isEncryptedYjsState } from './yjs-encrypt.js';
import {
  registerLiveHandlers,
  unregisterLiveHandlers,
  type LiveMessage,
  type LiveTarget,
} from './live-notifier.js';

const SESSION_COOKIE_NAME = 'session_token';

/**
 * Track the last authenticated userId per document so that onStoreDocument
 * can still persist changes even after all users have disconnected.
 */
const lastKnownUserByDocument = new Map<string, string>();

/**
 * Documents whose last store failed. Their changes exist only in memory, so the server
 * must not unload them, and must try again until the database takes them.
 */
const failedStores = new Set<string>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const retryAttempts = new Map<string, number>();

function clearFailedStore(documentName: string): void {
  const timer = retryTimers.get(documentName);
  if (timer !== undefined) clearTimeout(timer);
  retryTimers.delete(documentName);
  retryAttempts.delete(documentName);
  failedStores.delete(documentName);
}

/**
 * Parse cookies from a cookie header string
 */
function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  cookieHeader.split(';').forEach((cookie) => {
    const [name, ...rest] = cookie.split('=');
    if (name && rest.length > 0) {
      cookies[name.trim()] = rest.join('=').trim();
    }
  });

  return cookies;
}

/**
 * Context passed through Hocuspocus hooks
 */
export interface HocuspocusContext {
  documentName: string;
  token: string;
  requestHeaders: Record<string, string>;
  connection: {
    readOnly: boolean;
  };
  context?: {
    userId: string;
    organizationId: string;
    userName?: string;
  };
}

/**
 * Parse a document name. Format: "orgId/pageId/lineage". Older web apps send
 * no lineage: they parse here so that onAuthenticate can say why it refuses.
 */
export function parseDocumentName(
  documentName: string
): { organizationId: string; pageId: string; lineage: string | null } | null {
  const parts = documentName.split('/');
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part)) {
    return null;
  }
  const [organizationId, pageId, lineage = null] = parts as [string, string, string?];
  return { organizationId, pageId, lineage };
}

/** Why a page may not sync; the provider passes it to the web app. */
type Refusal = 'page-not-synced' | 'update-or-reload';

function refusal(reason: Refusal): Error {
  return Object.assign(new Error(reason), { reason });
}

/**
 * The sync gate: only a SYNCED page syncs, and only with a client that holds
 * its Yjs history. A copy with another history would be added to the stored
 * body, not merged with it.
 */
function assertMaySync(
  access: collaborationService.PageAccessResult,
  lineage: string | null
): asserts lineage is string {
  if (access.syncState !== 'SYNCED') throw refusal('page-not-synced');
  if (!lineage || lineage !== access.yjsLineage) throw refusal('update-or-reload');
}

/** The document name of a load or a store: it must name a lineage. */
function syncTarget(documentName: string): collaborationService.SyncTarget | null {
  const parsed = parseDocumentName(documentName);
  return parsed?.lineage ? { ...parsed, lineage: parsed.lineage } : null;
}

/**
 * Store the open document of a SYNCED page now, as the debounced store would,
 * and say so when that fails (the debounced store only logs). Another writer of
 * the page calls it first, so that it reads a state that holds every edit the
 * server has. Nothing to store when no document is open.
 * @throws PAGE_FLUSH_FAILED
 */
export async function flushLoadedDocument(
  target: collaborationService.SyncTarget & { userId: string }
): Promise<void> {
  const document = serverInstance?.documents.get(
    `${target.organizationId}/${target.pageId}/${target.lineage}`
  );
  if (!document) return;
  try {
    const org = await prisma.organization.findUnique({
      where: { id: target.organizationId },
      select: { isEncrypted: true },
    });
    const state = Buffer.from(Y.encodeStateAsUpdate(document));
    const stored = await collaborationService.storeDocument(
      target,
      org?.isEncrypted ? (encryptYjsState(state, target.organizationId) as Buffer) : state,
      target.userId
    );
    if (!stored) throw new Error('the page is not SYNCED under this name');
  } catch (error) {
    logger.error(error, '[hocuspocus] could not store the open document of page %s', target.pageId);
    throw new Error('PAGE_FLUSH_FAILED', { cause: error });
  }
}

/**
 * Identify the user of a connection: a WS token or session token sent by the
 * client, or the session cookie of the upgrade request.
 */
async function identifyUser(
  clientToken: string,
  cookieToken: string | undefined
): Promise<{ userId: string; userName?: string } | null> {
  // 1. Try WS token first (passed by client)
  if (clientToken) {
    const userId = validateWsToken(clientToken, env.SESSION_SECRET ?? env.APP_SECRET);
    if (userId) return { userId };
  }

  // 2. Fall back to the session cookie, 3. then the client token as a session token
  for (const token of [cookieToken, clientToken]) {
    if (!token) continue;
    const session = await getSessionByToken(token);
    if (session) {
      return { userId: session.userId, userName: session.user.name || session.user.email };
    }
  }

  return null;
}

/**
 * Create and configure the Hocuspocus instance for Fastify integration
 */
export function createHocuspocusServer(): Hocuspocus {
  const server = new Hocuspocus({
    name: 'librediary-collab',

    // Explicit debounce: save 2s after last change, max 10s after first change
    debounce: 2000,
    maxDebounce: 10000,

    /**
     * Authentication hook - validates session and page access
     */
    async onAuthenticate(data) {
      const { documentName, requestHeaders } = data;

      // Extract token from cookie header (browser sends cookies with WebSocket upgrade)
      // requestHeaders is typed as web-standard Headers in v4 but the Node.js ws adapter
      // still passes plain IncomingHttpHeaders at runtime — cast to access .cookie directly.
      const cookies = parseCookies((requestHeaders as unknown as Record<string, string>)?.cookie);
      const cookieToken = cookies[SESSION_COOKIE_NAME];

      // Also check for token passed directly from client (WS token or session token)
      const clientToken = data.token;

      // Parse document name to get org and page IDs
      const parsed = parseDocumentName(documentName);
      if (!parsed) {
        throw new Error('Invalid document name format');
      }

      const user = await identifyUser(clientToken, cookieToken);
      const userId = user?.userId;
      const userName = user?.userName;

      // Require authentication
      if (!userId) {
        throw new Error('Authentication required');
      }

      // Check if user has access to this page
      const access = await collaborationService.validatePageAccess(parsed.pageId, userId);

      // The client chooses the document name: the page must really belong to the
      // organisation it names, which load, store and encryption keys rely on.
      if (!access.hasAccess || access.organizationId !== parsed.organizationId) {
        throw new Error('Access denied to this document');
      }

      // Before any load: nothing of a refused page is read or written
      assertMaySync(access, parsed.lineage);

      // Hocuspocus rejects the updates of a read-only connection
      data.connectionConfig.readOnly = access.readOnly;

      // Track the last writer of this document so onStoreDocument
      // can still save after all users disconnect
      if (!access.readOnly) {
        lastKnownUserByDocument.set(documentName, userId);
      }

      // Return context for subsequent hooks
      return {
        userId,
        organizationId: parsed.organizationId,
        userName,
      };
    },

    /**
     * Load document from database
     */
    async onLoadDocument(data) {
      const { documentName } = data;

      // openDirectConnection() does not run onAuthenticate: the load checks too.
      // A refused or failed load must throw. An empty document served instead
      // would be stored over the page's content.
      const target = syncTarget(documentName);
      if (!target) {
        logger.warn('[hocuspocus] refused to load document %s: no lineage', documentName);
        throw refusal('update-or-reload');
      }

      let yjsState = await collaborationService.loadDocument(target);

      if (yjsState) {
        // Decrypt if stored encrypted (for encrypted workspaces)
        if (isEncryptedYjsState(yjsState)) {
          yjsState = decryptYjsState(yjsState, target.organizationId);
        }

        // Apply stored state to the Yjs document
        Y.applyUpdate(data.document, new Uint8Array(yjsState));
      }

      return data.document;
    },

    /**
     * Store document to database (debounced by Hocuspocus)
     */
    async onStoreDocument(data) {
      // In Hocuspocus v4, the per-connection auth context is exposed as
      // `lastContext` (renamed from `context` in v3).
      const { documentName, lastContext, document } = data;

      const target = syncTarget(documentName);
      if (!target) {
        logger.warn('[hocuspocus] refused to store document %s: no lineage', documentName);
        return;
      }

      // Use lastContext userId if available, otherwise fall back to the last
      // authenticated user for this document. This ensures the final save
      // after all users disconnect still persists.
      const userId = lastContext?.userId || lastKnownUserByDocument.get(documentName);
      if (!userId) {
        logger.warn(
          '[hocuspocus] no userId available for storing document %s — skipping save',
          documentName
        );
        return;
      }

      try {
        // Encode current document state
        let yjsState = Buffer.from(Y.encodeStateAsUpdate(document));

        // Check if workspace has E2EE enabled — if so, encrypt at rest and skip text extraction
        const org = await prisma.organization.findUnique({
          where: { id: target.organizationId },
          select: { isEncrypted: true },
        });

        if (org?.isEncrypted) {
          // Encrypt yjsState at rest before storing to database
          yjsState = encryptYjsState(yjsState, target.organizationId) as Buffer<ArrayBuffer>;
        }

        const stored = await collaborationService.storeDocument(target, yjsState, userId);
        clearFailedStore(documentName);
        if (!stored) {
          logger.warn(
            '[hocuspocus] skipped the store of %s: the page is not SYNCED under this name',
            documentName
          );
          return;
        }

        if (!org?.isEncrypted) {
          // Extract plain text from Yjs doc for search indexing
          const plainContent = yjsDocToText(document);

          // Update plainContent in PostgreSQL (triggers search_vector update)
          const page = await prisma.page.update({
            where: { id: target.pageId },
            data: { plainContent },
            select: { id: true, title: true, createdById: true, createdAt: true, updatedAt: true },
          });

          // Index to Meilisearch (fire-and-forget)
          indexPage({
            id: page.id,
            title: page.title,
            plainContent,
            orgId: target.organizationId,
            createdById: page.createdById,
            createdAt: Math.floor(page.createdAt.getTime() / 1000),
            updatedAt: Math.floor(page.updatedAt.getTime() / 1000),
          }).catch((err) => {
            logger.error(
              err,
              '[meilisearch] failed to index page from collaboration %s',
              target.pageId
            );
          });
        }
      } catch (error) {
        logger.error(
          error,
          '[hocuspocus] error storing document %s: it stays in memory and the store runs again',
          documentName
        );
        scheduleStoreRetry(server, data);
        // Throw: Hocuspocus then keeps the document loaded. Swallowing the error made it
        // count the store as done and unload the document with its changes. The error
        // stops at Hocuspocus; no connection is closed.
        throw error;
      }
    },

    /**
     * Never unload a document whose changes the database does not have yet.
     */
    async beforeUnloadDocument({ documentName }) {
      if (failedStores.has(documentName)) {
        throw new Error(`the document ${documentName} has changes that are not stored`);
      }
    },

    /**
     * Handle new connections for awareness/presence
     */
    async onConnect(data) {
      const { context } = data;

      // Add user info to awareness for cursor display
      if (context?.userName) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Hocuspocus onConnect data typing does not expose connection.awareness
        (data as any).connection?.awareness?.setLocalStateField('user', {
          name: context.userName,
          color: generateUserColor(context.userId),
        });
      }
    },

    /**
     * Clean up on disconnect
     */
    async onDisconnect(_data) {
      // Hocuspocus handles cleanup automatically
      // This hook is available for custom cleanup if needed
    },
  });

  return server;
}

type StorePayload = Parameters<NonNullable<Hocuspocus['configuration']['onStoreDocument']>>[0];

/** Run the store of a document again after a failure, until it works or the document is gone. */
function scheduleStoreRetry(server: Hocuspocus, payload: StorePayload): void {
  const { documentName, document } = payload;
  failedStores.add(documentName);
  if (retryTimers.has(documentName)) return;
  const attempt = retryAttempts.get(documentName) ?? 0;
  if (attempt >= env.STORE_RETRY_MAX_ATTEMPTS) {
    // The error is permanent, or the database is down for long. The changes stay in memory and the
    // document is not unloaded. The next change to it, or the shutdown flush, tries again.
    logger.error(
      `[hocuspocus] gave up retrying the store of ${documentName} after ${attempt} failures: its changes exist only in memory`
    );
    return;
  }
  retryAttempts.set(documentName, attempt + 1);
  const delay = Math.min(env.STORE_RETRY_DELAY_MS * 2 ** attempt, env.STORE_RETRY_MAX_DELAY_MS);
  const timer = setTimeout(() => {
    retryTimers.delete(documentName);
    if (server.documents.get(documentName) !== document) {
      clearFailedStore(documentName);
      return;
    }
    // A failure schedules the next retry from the hook
    void server.storeDocumentHooks(document, payload, true);
  }, delay);
  timer.unref();
  retryTimers.set(documentName, timer);
}

// ===========================================
// ACCESS ON AN OPEN CONNECTION
// ===========================================

const REFUSED_CLOSE = { code: 4403, reason: 'access-denied' } as const;

/**
 * Check again, for every open connection (of one page, or of all), that the member may
 * still read the page, and whether the member may still edit it. A member who may not
 * read is closed. A member who may only read now gets a read-only connection and is told.
 * A database error closes nothing: the next check runs again.
 */
async function recheckOpenConnections(server: Hocuspocus, pageId: string | null): Promise<void> {
  for (const [name, document] of [...server.documents]) {
    const parsed = parseDocumentName(name);
    if (!parsed || (pageId !== null && parsed.pageId !== pageId)) continue;
    for (const connection of document.getConnections()) {
      const userId = (connection.context as { userId?: string } | undefined)?.userId;
      if (userId) await recheckConnection(connection, parsed, userId);
    }
  }
}

type OpenConnection = ReturnType<Document['getConnections']>[number];

/** One open connection: close it, make it read-only, or leave it. */
async function recheckConnection(
  connection: OpenConnection,
  parsed: NonNullable<ReturnType<typeof parseDocumentName>>,
  userId: string
): Promise<void> {
  try {
    const access = await collaborationService.validatePageAccess(parsed.pageId, userId);
    const mayRead =
      access.hasAccess &&
      access.organizationId === parsed.organizationId &&
      access.syncState === 'SYNCED' &&
      access.yjsLineage === parsed.lineage;
    if (!mayRead) {
      connection.close(REFUSED_CLOSE);
    } else if (access.readOnly && !connection.readOnly) {
      connection.readOnly = true;
      connection.sendStateless(JSON.stringify({ type: 'access-changed' }));
    }
  } catch (error) {
    logger.warn(error, '[hocuspocus] could not check the access of an open connection');
  }
}

/** Tell the connected browsers of a page. A page that is not open has none. */
function announce(server: Hocuspocus, target: LiveTarget, message: LiveMessage): void {
  for (const [name, document] of server.documents) {
    const parsed = parseDocumentName(name);
    if (parsed?.organizationId === target.organizationId && parsed.pageId === target.pageId) {
      document.broadcastStateless(JSON.stringify(message));
    }
  }
}

/**
 * Generate a consistent hex colour for a user based on their ID.
 * Uses 6-digit hex (#RRGGBB) as required by y-prosemirror.
 */
function generateUserColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = userId.charCodeAt(i) + ((hash << 5) - hash);
  }

  // Convert HSL (hue, 70% saturation, 50% lightness) to hex
  const hue = Math.abs(hash % 360);
  const s = 0.7,
    l = 0.5;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + hue / 30) % 12;
    const colour = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * colour)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

// Export singleton server instance
let serverInstance: Hocuspocus | null = null;
let recheckTimer: ReturnType<typeof setInterval> | null = null;
// One check at a time, and one more when a request came in during it
let rechecking: Promise<void> | null = null;
let recheckAgain: string | null | undefined;

function requestRecheck(server: Hocuspocus, pageId: string | null): void {
  if (rechecking) {
    // Two requests for different pages widen to all pages
    recheckAgain = recheckAgain === undefined || recheckAgain === pageId ? pageId : null;
    return;
  }
  rechecking = recheckOpenConnections(server, pageId)
    .catch((error: unknown) => logger.error(error, '[hocuspocus] access check failed'))
    .finally(() => {
      rechecking = null;
      if (recheckAgain !== undefined) {
        const next = recheckAgain;
        recheckAgain = undefined;
        if (serverInstance === server) requestRecheck(server, next);
      }
    });
}

export function getHocuspocusServer(): Hocuspocus {
  if (!serverInstance) {
    const server = createHocuspocusServer();
    serverInstance = server;
    registerLiveHandlers({
      recheck: (pageId) => requestRecheck(server, pageId),
      announce: (target, message) => announce(server, target, message),
    });
    recheckTimer = setInterval(
      () => requestRecheck(server, null),
      env.COLLAB_ACCESS_RECHECK_SECONDS * 1000
    );
    recheckTimer.unref();
  }
  return serverInstance;
}

/**
 * Gracefully shut down the Hocuspocus server.
 * Flushes all in-memory documents to the database before closing.
 */
export async function destroyHocuspocusServer(): Promise<void> {
  if (serverInstance) {
    logger.info('[hocuspocus] flushing all documents before shutdown...');

    // Flush every in-memory document to the database
    const flushPromises: Promise<unknown>[] = [];
    for (const [, document] of serverInstance.documents) {
      flushPromises.push(
        serverInstance
          .storeDocumentHooks(document, {
            clientsCount: document.getConnectionsCount(),
            lastContext: {},
            lastTransactionOrigin: undefined,
            document,
            documentName: document.name,
            instance: serverInstance,
          })
          .catch((err) => {
            logger.error(err, `[hocuspocus] failed to flush document ${document.name}`);
          })
      );
    }
    await Promise.all(flushPromises);

    // A document that is still here after the flush has changes that the database refused
    for (const [name] of serverInstance.documents) {
      if (failedStores.has(name)) {
        logger.error('[hocuspocus] shutdown with changes that are not stored: %s', name);
      }
    }
    if (recheckTimer) clearInterval(recheckTimer);
    recheckTimer = null;
    unregisterLiveHandlers();
    for (const name of [...failedStores]) clearFailedStore(name);
    serverInstance.closeConnections();
    lastKnownUserByDocument.clear();
    serverInstance = null;
    logger.info('[hocuspocus] shutdown complete');
  }
}
