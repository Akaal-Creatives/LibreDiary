import { Hocuspocus, type Document } from '@hocuspocus/server';
import * as Y from 'yjs';
import {
  CONTENT_FORMAT_ENVELOPE,
  CONTENT_FORMAT_READABLE,
  keyEpochOfSuffix,
} from '@librediary/shared/utils';
import * as collaborationService from './collaboration.service.js';
import { getSessionByToken } from '../../services/session.service.js';
import { validateWsToken } from '../../utils/tokens.js';
import { env } from '../../config/index.js';
import { yjsDocToText } from '../../utils/yjs-to-text.js';
import { prisma } from '../../lib/prisma.js';
import { indexPage } from '../search/meilisearch.service.js';
import { FIRST_KEY_EPOCH } from '../../utils/key-epoch.js';
import { logger } from '../../lib/logger.js';
import { encryptYjsState, decryptYjsState, isEncryptedYjsState } from './yjs-encrypt.js';
import {
  assertEnvelopeBytes,
  checkSyncMessage,
  encodeEnvelopeDocument,
  EnvelopeRefusal,
} from './envelope-guard.js';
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

/** What a document name says. The lineage is null for the two-part name of older web apps. */
export interface ParsedDocumentName {
  organizationId: string;
  pageId: string;
  lineage: string | null;
  format: collaborationService.ContentFormat;
  keyEpoch: number;
}

/**
 * Parse a document name: "orgId/pageId/lineage", with "/e2ee2" after it for an envelope
 * document. Older web apps send no lineage: they parse here so that onAuthenticate can say
 * why it refuses.
 */
export function parseDocumentName(documentName: string): ParsedDocumentName | null {
  const parts = documentName.split('/');
  if (parts.length < 2 || parts.length > 4 || parts.some((part) => !part)) {
    return null;
  }
  const [organizationId, pageId, lineage = null, suffix] = parts as [
    string,
    string,
    string?,
    string?,
  ];
  const keyEpoch = suffix === undefined ? FIRST_KEY_EPOCH : keyEpochOfSuffix(suffix);
  if (keyEpoch === null) return null;
  return {
    organizationId,
    pageId,
    lineage,
    format: suffix === undefined ? CONTENT_FORMAT_READABLE : CONTENT_FORMAT_ENVELOPE,
    keyEpoch,
  };
}

/** The open documents of a page, of each format and each workspace key. */
function openDocumentsOf(page: collaborationService.SyncedPageRef) {
  const name = `${page.organizationId}/${page.pageId}/${page.lineage}`;
  return [...(serverInstance?.documents ?? [])].filter(
    ([open]) => open === name || open.startsWith(`${name}/`)
  );
}

/** Why a page may not sync; the provider passes it to the web app. */
type Refusal = 'page-not-synced' | 'update-or-reload';

function refusal(reason: Refusal): Error {
  return Object.assign(new Error(reason), { reason });
}

/** Whether the name has the format of the workspace and, for an envelope document, its key. */
function hasPresentName(
  access: collaborationService.PageAccessResult,
  name: ParsedDocumentName
): boolean {
  if (access.contentFormat !== name.format) return false;
  return name.format !== CONTENT_FORMAT_ENVELOPE || access.keyEpoch === name.keyEpoch;
}

/**
 * The sync gate: only a SYNCED page syncs, and only with a client that holds its Yjs
 * history. A copy with another history would be added to the stored body, not merged with
 * it. The name must have the format of the workspace: this is the one place that decides it.
 * Returns why the page may not sync under the name, or null.
 */
function refusalOf(
  access: collaborationService.PageAccessResult,
  name: ParsedDocumentName
): Refusal | null {
  if (access.syncState !== 'SYNCED') return 'page-not-synced';
  if (!hasPresentName(access, name)) return 'update-or-reload';
  if (!name.lineage || name.lineage !== access.yjsLineage) return 'update-or-reload';
  // The state of the page is not an envelope document yet: it has nothing that may sync
  if (access.unconverted) return 'page-not-synced';
  return null;
}

function assertMaySync(
  access: collaborationService.PageAccessResult,
  name: ParsedDocumentName
): void {
  const reason = refusalOf(access, name);
  if (reason) throw refusal(reason);
}

/** The document name of a load or a store: it must name a lineage. */
function syncTarget(documentName: string): collaborationService.SyncTarget | null {
  const parsed = parseDocumentName(documentName);
  return parsed?.lineage ? { ...parsed, lineage: parsed.lineage } : null;
}

/**
 * Write the state of an open document to its page: the one way from the memory to the
 * database. An envelope document is stored as it is. A readable one is encrypted at rest
 * when the workspace is encrypted.
 * @returns whether a row was written, and whether the server may index the text
 * @throws EnvelopeRefusal when an envelope document holds anything but entries
 */
async function writeState(
  document: Y.Doc,
  target: collaborationService.SyncTarget,
  userId: string
): Promise<{ stored: boolean; indexable: boolean }> {
  if (target.format === CONTENT_FORMAT_ENVELOPE) {
    const envelope = Buffer.from(encodeEnvelopeDocument(document));
    const stored = await collaborationService.storeDocument(target, envelope, userId);
    return { stored, indexable: false };
  }
  const state = Buffer.from(Y.encodeStateAsUpdate(document));
  const org = await prisma.organization.findUnique({
    where: { id: target.organizationId },
    select: { isEncrypted: true },
  });
  const stored = await collaborationService.storeDocument(
    target,
    org?.isEncrypted ? encryptYjsState(state, target.organizationId) : state,
    userId
  );
  return { stored, indexable: !org?.isEncrypted };
}

/**
 * Store the open document of a SYNCED page now, as the debounced store would,
 * and say so when that fails (the debounced store only logs). Another writer of
 * the page calls it first, so that it reads a state that holds every edit the
 * server has. Nothing to store when no document is open.
 * @throws PAGE_FLUSH_FAILED
 */
export async function flushLoadedDocument(
  page: collaborationService.SyncedPageRef & { userId: string }
): Promise<void> {
  for (const [name, document] of openDocumentsOf(page)) {
    const target = syncTarget(name);
    if (!target) continue;
    try {
      const { stored } = await writeState(document, target, page.userId);
      if (!stored) throw new Error('the page is not SYNCED under this name');
    } catch (error) {
      logger.error(error, '[hocuspocus] could not store the open document of page %s', page.pageId);
      throw new Error('PAGE_FLUSH_FAILED', { cause: error });
    }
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
      assertMaySync(access, parsed);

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
        if (target.format === CONTENT_FORMAT_ENVELOPE) {
          // Never opened. Bytes under the wrong format must not become a document here
          assertEnvelopeBytes(yjsState);
        } else if (isEncryptedYjsState(yjsState)) {
          // Decrypt if stored encrypted (for encrypted workspaces)
          yjsState = decryptYjsState(yjsState, target.organizationId);
        }

        // Apply stored state to the Yjs document
        Y.applyUpdate(data.document, new Uint8Array(yjsState));
      }

      return data.document;
    },

    /**
     * Check a sync message before Hocuspocus applies it. A throw applies nothing and closes
     * the connection to the document. The close message carries the reason to the browser.
     */
    async beforeSync({ documentName, document, connection, type, payload }) {
      if (parseDocumentName(documentName)?.format !== CONTENT_FORMAT_ENVELOPE) return;
      checkSyncMessage(
        document,
        type,
        payload,
        connection.readOnly
          ? null
          : {
              entryMaxBytes: env.E2EE_ENTRY_MAX_BYTES,
              documentMaxBytes: env.E2EE_DOCUMENT_MAX_BYTES,
            }
      );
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
        const { stored, indexable } = await writeState(document, target, userId);
        clearFailedStore(documentName);
        if (!stored) {
          logger.warn(
            '[hocuspocus] skipped the store of %s: the page is not SYNCED under this name',
            documentName
          );
          return;
        }

        if (indexable) {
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
        if (error instanceof EnvelopeRefusal) {
          dropRefusedDocument(document, error);
          return;
        }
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

/**
 * An envelope document holds content that the server must not store. Only code on the server
 * can have put it there. No later try can work, so there is no retry and the document may
 * unload: the page keeps the last state that was stored. The browsers are told, because no
 * edit is stored any more.
 */
function dropRefusedDocument(document: Document, error: EnvelopeRefusal): void {
  logger.error(
    error,
    '[hocuspocus] refused to store document %s: its changes since the last store are dropped',
    document.name
  );
  clearFailedStore(document.name);
  for (const connection of document.getConnections()) {
    connection.close({ code: REFUSED_CLOSE.code, reason: error.reason });
  }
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
  parsed: ParsedDocumentName,
  userId: string
): Promise<void> {
  try {
    const access = await collaborationService.validatePageAccess(parsed.pageId, userId);
    const mayRead = access.hasAccess && access.organizationId === parsed.organizationId;
    if (!mayRead || refusalOf(access, parsed)) {
      // A browser that used the old name of the page must load it again under the new one
      const reason =
        mayRead && !hasPresentName(access, parsed) ? 'update-or-reload' : REFUSED_CLOSE.reason;
      connection.close({ code: REFUSED_CLOSE.code, reason });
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
 * Run the store that waits for a document now, and wait until the database has the changes.
 * The store keeps the member who made them. A document without changes is not stored: that
 * would name a member who only opened the page as its editor.
 */
async function finishStore(server: Hocuspocus, document: Document): Promise<void> {
  const id = `onStoreDocument-${document.name}`;
  await server.debouncer.executeNow(id);
  // A store that ran already, and one that waited for it
  while (server.debouncer.isCurrentlyExecuting(id)) {
    await document.saveMutex.runExclusive(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
  }
  const failed = server.failedStores.get(document.name);
  if (failed) await server.storeDocumentHooks(document, failed, true);
}

/**
 * Gracefully shut down the Hocuspocus server.
 * Stores every change that the database does not have yet before closing.
 */
export async function destroyHocuspocusServer(): Promise<void> {
  if (serverInstance) {
    logger.info('[hocuspocus] flushing all documents before shutdown...');

    const server = serverInstance;
    await Promise.all(
      [...server.documents.values()].map((document) =>
        finishStore(server, document).catch((err) => {
          logger.error(err, `[hocuspocus] failed to flush document ${document.name}`);
        })
      )
    );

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
