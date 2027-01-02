import { prisma } from '../../lib/prisma.js';
import { diffLines } from 'diff';
import { assertCanChange } from '../permissions/permissions.service.js';
import { yjsStateToText } from '../../utils/yjs-to-text.js';
import { isEncryptedYjsState, decryptYjsState } from './yjs-encrypt.js';
import {
  announcePageUpdate,
  invalidatePageTreeCache,
  isOrgEncrypted,
  openState,
} from '../pages/pages.service.js';
import { logAudit } from '../audit/audit.service.js';
import { PageContentChangedError } from '../../utils/errors.js';
import { isSealedContent } from '@librediary/shared/utils';
import { flushLoadedDocument } from './hocuspocus.js';
import {
  assertReadableWorkspace,
  CONTENT_FORMAT_ERROR,
  isEnvelopeState,
} from '../../utils/content-format.js';
import { checkKeyEpoch, holdWorkspace, KeyEpochError } from '../../utils/key-epoch.js';
import { fitsWorkspace } from '../../utils/content-form.js';
import { htmlToText } from '../../utils/html-to-text.js';
import { logger } from '../../lib/logger.js';
import type { Page, PageVersion } from '../../generated/prisma/client.js';

// ===========================================
// TYPES
// ===========================================

export interface DiffChange {
  type: 'added' | 'removed' | 'equal';
  value: string;
}

export interface DiffResult {
  from: {
    versionId: string;
    version: number;
    title: string;
    createdAt: Date;
  };
  to: {
    versionId: string;
    version: number | null;
    title: string;
    createdAt: Date;
  };
  titleChanged: boolean;
  changes: DiffChange[];
  stats: {
    additions: number;
    deletions: number;
  };
}

/** The page, if it is in the organisation, not in the bin and the user may change it. */
async function findWritablePage(organizationId: string, pageId: string, userId: string) {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  if (page.trashedAt) {
    throw new Error('PAGE_IN_TRASH');
  }

  await assertCanChange(organizationId, [pageId], userId);
  return page;
}

/**
 * Create a new version snapshot of a page
 */
export async function createVersion(organizationId: string, pageId: string, userId: string) {
  const source = await findWritablePage(organizationId, pageId, userId);

  // The stored state of a SYNCED page can be behind its open document: store that
  // first, so that the version holds every edit the server has. A failure stops here
  if (source.syncState === 'SYNCED' && source.yjsLineage) {
    await flushLoadedDocument({
      organizationId,
      pageId,
      lineage: source.yjsLineage,
      userId,
    });
  }

  const version = await prisma.$transaction(async (tx) => {
    await holdWorkspace(tx, organizationId);
    // After the hold: an upgrade can convert the page until then
    const page = await tx.page.findFirst({ where: { id: pageId, organizationId } });
    if (!page) throw new Error('PAGE_NOT_FOUND');
    if (page.trashedAt) throw new Error('PAGE_IN_TRASH');

    return tx.pageVersion.create({
      data: {
        pageId,
        version: (await tx.pageVersion.count({ where: { pageId } })) + 1,
        title: page.title,
        htmlContent: page.htmlContent,
        yjsState: page.yjsState,
        yjsFormat: page.yjsFormat,
        htmlKeyEpoch: page.htmlKeyEpoch,
        yjsKeyEpoch: page.yjsKeyEpoch,
        createdById: userId,
      },
    });
  });

  return withSavedTextFlag(version);
}

/** `hasSavedText` false: only the browser can make the text of the version. */
function withSavedTextFlag<T extends { htmlContent: string | null }>(version: T) {
  return { ...version, hasSavedText: version.htmlContent !== null };
}

/**
 * Get all versions for a page, ordered by version descending
 */
export async function getVersions(organizationId: string, pageId: string) {
  // Verify page exists and belongs to organization
  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  const versions = await prisma.pageVersion.findMany({
    where: { pageId },
    orderBy: { version: 'desc' },
    include: {
      createdBy: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
    },
  });

  // The list says whether there is a text; one version carries it
  return versions.map((version) => {
    const { htmlContent: _text, ...listed } = withSavedTextFlag(version);
    return listed;
  });
}

/**
 * Get a specific version by ID
 */
export async function getVersion(organizationId: string, pageId: string, versionId: string) {
  // Verify page exists and belongs to organization
  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      organizationId,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  const version = await prisma.pageVersion.findFirst({
    where: {
      id: versionId,
      pageId,
    },
  });

  return version && withSavedTextFlag(version);
}

/**
 * The state of a version, for a member who can edit: the browser makes the text from it. A
 * readable one is sent only where there is no saved text, with the encryption at rest removed.
 * An envelope document is always sent, as it is stored, and the answer names the format: the
 * saved text beside it has no drawings or notes, and it can be behind.
 */
export async function getVersionState(
  organizationId: string,
  pageId: string,
  versionId: string,
  userId: string
): Promise<{ state: string; yjsFormat?: number; yjsKeyEpoch?: number }> {
  await findWritablePage(organizationId, pageId, userId);
  const version = await findVersion(pageId, versionId);

  if (version.htmlContent !== null && !isEnvelopeState(version)) {
    throw new Error('VERSION_HAS_SAVED_TEXT');
  }
  if (!version.yjsState) {
    throw new Error('VERSION_STATE_NOT_FOUND');
  }
  if (isEnvelopeState(version)) {
    return {
      state: Buffer.from(version.yjsState).toString('base64'),
      yjsFormat: version.yjsFormat,
      yjsKeyEpoch: version.yjsKeyEpoch,
    };
  }
  await assertReadableWorkspace(organizationId);

  try {
    return { state: openState(version.yjsState, organizationId).toString('base64') };
  } catch (error) {
    logger.warn(error, '[versions] cannot read the state of version %s', versionId);
    throw new Error('VERSION_STATE_UNREADABLE', { cause: error });
  }
}

async function findVersion(pageId: string, versionId: string): Promise<PageVersion> {
  const version = await prisma.pageVersion.findFirst({
    where: { id: versionId, pageId },
  });

  if (!version) {
    throw new Error('VERSION_NOT_FOUND');
  }

  return version;
}

/**
 * The text a restore writes: the version's own, or the one the browser made
 * for a version the server has no usable text of.
 */
function textToRestore(
  version: PageVersion,
  encrypted: boolean,
  fromBrowser: string | undefined
): string {
  const own = version.htmlContent;
  if (own !== null && fitsWorkspace(own, encrypted)) {
    if (fromBrowser !== undefined) throw new Error('RESTORE_BODY_NOT_ALLOWED');
    return own;
  }
  // Ciphertext left from a time of encryption: nobody can read it any more
  if (own !== null && !encrypted) throw new Error('VERSION_UNREADABLE');
  if (fromBrowser === undefined) throw new Error('RESTORE_IN_BROWSER');
  if (!fitsWorkspace(fromBrowser, encrypted)) throw new Error('CONTENT_FORM_MISMATCH');
  return fromBrowser;
}

export interface RestoreInput {
  /** The contentRevision of the page the user was looking at. */
  expectedRevision?: number;
  /** Made by the browser, for a version without saved text. */
  htmlContent?: string;
  /** The number of the workspace key that sealed htmlContent. */
  keyEpoch?: number;
}

/**
 * Restore a page to a specific version. In one transaction: only if the body is
 * still the one the user saw, keep the present page as a new version, then
 * write the text and title. yjsState is not written: it holds the annotations,
 * and the body in it is not the one the page shows.
 * @throws PageContentChangedError
 */
export async function restoreVersion(
  organizationId: string,
  pageId: string,
  versionId: string,
  userId: string,
  { expectedRevision, htmlContent, keyEpoch }: RestoreInput
): Promise<Page> {
  const page = await findWritablePage(organizationId, pageId, userId);
  const version = await findVersion(pageId, versionId);

  // A write of the body under a live document would make a second source of
  // truth. The browser restores as an edit inside the live history. For every
  // version, whatever text it has
  if (page.syncState === 'SYNCED') {
    throw new Error('RESTORE_SYNCED');
  }

  // A canvas has no saved text: its elements exist only in yjsState
  if (page.type === 'canvas') {
    throw new Error('CANVAS_RESTORE_NOT_SUPPORTED');
  }
  if (expectedRevision === undefined) {
    throw new Error('REVISION_REQUIRED');
  }

  const encrypted = await isOrgEncrypted(organizationId);
  const text = textToRestore(version, encrypted, htmlContent);
  // textToRestore refuses a text from the browser beside an own one
  const htmlKeyEpoch =
    htmlContent === undefined
      ? version.htmlKeyEpoch
      : await checkKeyEpoch(organizationId, keyEpoch);
  const plainContent = encrypted ? undefined : htmlToText(text);
  const target = { id: pageId, organizationId };

  const restored = await prisma.$transaction(async (tx) => {
    const org = await holdWorkspace(tx, organizationId);
    // An older key: the upgrade seals the page again. Without one, no member could open it
    if (org.isEncrypted && org.keyEpoch !== htmlKeyEpoch && !org.upgrading) {
      throw new KeyEpochError(org.keyEpoch);
    }
    // Before the rest, and conditional: it locks the row, so that no save comes between
    const [present] = await tx.page.updateManyAndReturn({
      where: {
        ...target,
        trashedAt: null,
        contentRevision: expectedRevision,
        syncState: { not: 'SYNCED' },
      },
      data: { contentRevision: { increment: 1 } },
    });
    if (!present) {
      const current = await tx.page.findFirst({ where: target });
      if (!current) throw new Error('PAGE_NOT_FOUND');
      if (current.trashedAt) throw new Error('PAGE_IN_TRASH');
      if (current.syncState === 'SYNCED') throw new Error('RESTORE_SYNCED');
      throw new PageContentChangedError(current.contentRevision);
    }

    await tx.pageVersion.create({
      data: {
        pageId,
        version: (await tx.pageVersion.count({ where: { pageId } })) + 1,
        title: present.title,
        htmlContent: present.htmlContent,
        yjsState: present.yjsState,
        yjsFormat: present.yjsFormat,
        htmlKeyEpoch: present.htmlKeyEpoch,
        yjsKeyEpoch: present.yjsKeyEpoch,
        beforeRestoreOf: version.version,
        createdById: userId,
      },
    });

    return tx.page.update({
      where: { id: pageId },
      data: {
        title: version.title,
        htmlContent: text,
        htmlKeyEpoch,
        ...(plainContent !== undefined && { plainContent }),
        // The text no longer comes from the conversion of the page's state
        htmlFromYjs: false,
        updatedById: userId,
      },
    });
  });

  invalidatePageTreeCache(organizationId);
  announcePageUpdate(restored, encrypted, plainContent);
  logAudit({
    action: 'PAGE_UPDATED',
    userId,
    organizationId,
    resourceType: 'page',
    resourceId: pageId,
  });

  return restored;
}

interface DiffSide {
  htmlContent: string | null;
  yjsState: Uint8Array | null;
  yjsFormat: number;
}

/** The saved text where the server can read it, else the text of the state. */
function diffText(side: DiffSide, organizationId: string): string {
  const { htmlContent, yjsState } = side;
  if (htmlContent != null && !isSealedContent(htmlContent)) return htmlToText(htmlContent);
  if (!yjsState) return '';
  if (isEnvelopeState(side)) throw new Error(CONTENT_FORMAT_ERROR.code);
  const state = isEncryptedYjsState(yjsState)
    ? decryptYjsState(yjsState, organizationId)
    : yjsState;
  return yjsStateToText(state);
}

/**
 * Compare two versions and return a structured diff.
 * If `toVersionId` is "current", compares against the live page state.
 * @throws CONTENT_FORMAT_NOT_SUPPORTED where the server cannot read the two sides
 */
export async function diffVersions(
  organizationId: string,
  pageId: string,
  fromVersionId: string,
  toVersionId: string
): Promise<DiffResult> {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }
  await assertReadableWorkspace(organizationId);

  const fromVersion = await findVersion(pageId, fromVersionId);

  // Determine "to" side: either a specific version or the current page state
  let to: DiffSide & { title: string };
  let toVersionNumber: number | null;
  let toCreatedAt: Date;
  let toId: string;

  if (toVersionId === 'current') {
    to = page;
    toVersionNumber = null;
    toCreatedAt = page.updatedAt;
    toId = 'current';
  } else {
    const toVersion = await findVersion(pageId, toVersionId);
    to = toVersion;
    toVersionNumber = toVersion.version;
    toCreatedAt = toVersion.createdAt;
    toId = toVersion.id;
  }

  const toTitle = to.title;
  const fromText = diffText(fromVersion, organizationId);
  const toText = diffText(to, organizationId);

  // Compute line-level diff
  const diffs = diffLines(fromText, toText);

  const changes: DiffChange[] = diffs.map((part) => ({
    type: part.added ? 'added' : part.removed ? 'removed' : 'equal',
    value: part.value,
  }));

  const stats = {
    additions: diffs.filter((p) => p.added).reduce((sum, p) => sum + (p.count ?? 0), 0),
    deletions: diffs.filter((p) => p.removed).reduce((sum, p) => sum + (p.count ?? 0), 0),
  };

  return {
    from: {
      versionId: fromVersion.id,
      version: fromVersion.version,
      title: fromVersion.title,
      createdAt: fromVersion.createdAt,
    },
    to: {
      versionId: toId,
      version: toVersionNumber,
      title: toTitle,
      createdAt: toCreatedAt,
    },
    titleChanged: fromVersion.title !== toTitle,
    changes,
    stats,
  };
}
