/**
 * A small hand-off between the services and the live collaboration server. A service calls
 * these functions. The Hocuspocus module registers what they do. No service imports
 * Hocuspocus, so there is no import cycle, and a test with no live server does nothing.
 */

import { logger } from '../../lib/logger.js';

type RecheckHandler = (pageId: string | null) => void;
type AnnounceHandler = (target: LiveTarget, message: LiveMessage) => void;

export interface LiveTarget {
  organizationId: string;
  pageId: string;
}

/** What a connected browser can be told. */
export type LiveMessage = { type: 'incoming-copy' } | { type: 'access-changed' };

let recheckHandler: RecheckHandler | null = null;
let announceHandler: AnnounceHandler | null = null;

export function registerLiveHandlers(handlers: {
  recheck: RecheckHandler;
  announce: AnnounceHandler;
}): void {
  recheckHandler = handlers.recheck;
  announceHandler = handlers.announce;
}

export function unregisterLiveHandlers(): void {
  recheckHandler = null;
  announceHandler = null;
}

/**
 * Check again who may read and edit a page that is open. `null`: every open page.
 * Never throws: the caller has already changed the permission.
 */
export function requestAccessRecheck(pageId: string | null): void {
  try {
    recheckHandler?.(pageId);
  } catch (error) {
    // The interval check of the server still runs
    logger.warn(error, '[live-notifier] the access re-check could not start');
  }
}

/** Tell the browsers that have the page open. Nothing happens when none has. */
export function announceToOpenPage(target: LiveTarget, message: LiveMessage): void {
  announceHandler?.(target, message);
}
