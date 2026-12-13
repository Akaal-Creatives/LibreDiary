import { getMeilisearchClient, PAGES_INDEX } from '../../lib/meilisearch.js';
import { isMeilisearchAvailable } from './meilisearch.init.js';
import { logger } from '../../lib/logger.js';

/**
 * Shape of a page document stored in the Meilisearch index.
 */
export interface MeiliPageDocument {
  id: string;
  title: string;
  plainContent: string;
  orgId: string;
  createdById: string;
  createdAt: number; // Unix timestamp (seconds)
  updatedAt: number; // Unix timestamp (seconds)
}

/**
 * Upsert a single page document into the Meilisearch index.
 * Fire-and-forget: errors are logged, never thrown.
 */
export async function indexPage(doc: MeiliPageDocument): Promise<void> {
  try {
    if (!isMeilisearchAvailable()) return;

    const client = getMeilisearchClient();
    if (!client) return;

    await client.index(PAGES_INDEX).addDocuments([doc]);
  } catch (err) {
    logger.error(err, 'failed to index page %s', doc.id);
  }
}

/**
 * Remove a page from the Meilisearch index.
 * Fire-and-forget: errors are logged, never thrown.
 */
export async function removePage(pageId: string): Promise<void> {
  try {
    if (!isMeilisearchAvailable()) return;

    const client = getMeilisearchClient();
    if (!client) return;

    await client.index(PAGES_INDEX).deleteDocument(pageId);
  } catch (err) {
    logger.error(err, 'failed to remove page %s', pageId);
  }
}

/**
 * Batch upsert multiple page documents for bulk reindexing.
 * Fire-and-forget: errors are logged, never thrown.
 */
export async function bulkIndex(docs: MeiliPageDocument[]): Promise<void> {
  try {
    if (!isMeilisearchAvailable()) return;
    if (docs.length === 0) return;

    const client = getMeilisearchClient();
    if (!client) return;

    await client.index(PAGES_INDEX).addDocuments(docs);
  } catch (err) {
    logger.error(err, 'failed to bulk index %d pages', docs.length);
  }
}

/** How long a removal waits for Meilisearch to finish its task. */
export const INDEX_REMOVAL_TIMEOUT_MS = 10_000;

/**
 * Delete every document of the given organisations from the index, and wait until
 * Meilisearch has done it. Used when page text of a workspace must stop being
 * searchable (encryption enabled, reindex). Unlike the calls above it does not
 * swallow errors: the caller must stop when the text is still in the index.
 * It does not consult the health check, because a stale "down" must not skip it.
 * @throws SEARCH_INDEX_UNAVAILABLE
 */
export async function removeOrganizationsFromIndex(orgIds: readonly string[]): Promise<void> {
  if (orgIds.length === 0) return;

  // Not configured: nothing was ever indexed
  const client = getMeilisearchClient();
  if (!client) return;

  const filter = orgIds.map((id) => `orgId = ${JSON.stringify(id)}`).join(' OR ');
  let task: { status: string; error?: { code: string } | null };
  try {
    task = await client
      .index(PAGES_INDEX)
      .deleteDocuments({ filter })
      .waitTask({ timeout: INDEX_REMOVAL_TIMEOUT_MS });
  } catch (err) {
    logger.error(err, 'failed to remove %d organisations from the index', orgIds.length);
    throw new Error('SEARCH_INDEX_UNAVAILABLE', { cause: err });
  }
  // A missing index holds no documents
  if (task.status === 'succeeded' || task.error?.code === 'index_not_found') return;
  logger.error({ task }, 'removal of %d organisations from the index failed', orgIds.length);
  throw new Error('SEARCH_INDEX_UNAVAILABLE');
}
