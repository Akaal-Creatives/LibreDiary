import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { isSealedContent } from '@librediary/shared/utils';
import { prisma } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { env } from '../../config/index.js';
import { PageContentChangedError } from '../../utils/errors.js';
import {
  claimIdempotencyKey,
  hashRequest,
  markIdempotencySucceeded,
  releaseIdempotencyKey,
  type IdempotencyTarget,
} from '../../utils/idempotency.js';
import { assertCanChange } from '../permissions/permissions.service.js';
import {
  decryptYjsState,
  encryptYjsState,
  isEncryptedYjsState,
} from '../collaboration/yjs-encrypt.js';
import {
  assertReadableWorkspace,
  CONTENT_FORMAT_ERROR,
  isEnvelopeState,
} from '../../utils/content-format.js';
import { FIRST_KEY_EPOCH, holdWorkspace, KeyEpochError } from '../../utils/key-epoch.js';
import { yjsDocToText } from '../../utils/yjs-to-text.js';
import { announcePageUpdate } from './pages.service.js';
import { logAudit } from '../audit/audit.service.js';

/**
 * Live adoption: a LEGACY (or NEEDS_CHOICE) page becomes SYNCED, which makes its Yjs
 * state the body. The server cannot read the editor schema and, in an encrypted
 * workspace, cannot read htmlContent, so it does not judge the content. The browser
 * does that on detached documents. The server guards the step: permission, state,
 * revision, the digests of the copies the browser saw, the size, and the checks that
 * it can make on the Yjs state. Before it writes, it stores the copies it replaces,
 * byte for byte, from the locked row.
 */

/**
 * What the browser decided. BOTH_EMPTY, ONLY_YJS and EQUAL send no bytes. CHOICE is a
 * member's answer on the compare screen: the two copies differ, and the browser sends the
 * state and the saved text that it made from the blocks the member kept.
 */
export type AdoptionOutcome = 'BOTH_EMPTY' | 'ONLY_HTML' | 'ONLY_YJS' | 'EQUAL' | 'CHOICE';

export interface ContentState {
  syncState: 'LEGACY' | 'NEEDS_CHOICE';
  contentRevision: number;
  yjsLineage: null;
  /** The Yjs state without the encryption at rest, base64; null when the page has none. */
  yjsState: string | null;
  /** sha256 of the opened state, or "none". The adoption names it. */
  stateDigest: string;
  /** sha256 of the stored htmlContent, or "none". The adoption names it. */
  htmlDigest: string;
}

export interface AdoptionResult {
  syncState: 'SYNCED';
  yjsLineage: string;
  contentRevision: number;
}

export interface AdoptionInput {
  expectedRevision: number;
  outcome: AdoptionOutcome;
  stateDigest: string;
  htmlDigest: string;
  /** Base64 Yjs state, for ONLY_HTML and CHOICE only. */
  yjsState?: string;
  /** The saved text that matches the state (an envelope in an encrypted workspace), for CHOICE only. */
  htmlContent?: string;
  /** The number of the key that sealed htmlContent. */
  keyEpoch?: number;
  idempotencyKey: string;
}

/** The page is not in the state the request was made from. */
export class AdoptionConflictError extends PageContentChangedError {
  constructor(
    contentRevision: number,
    readonly syncState: string,
    readonly yjsLineage: string | null
  ) {
    super(contentRevision);
  }
}

interface LockedPage {
  id: string;
  type: string;
  syncState: 'LEGACY' | 'SYNCED' | 'NEEDS_CHOICE';
  contentRevision: number;
  htmlContent: string | null;
  yjsState: Uint8Array | null;
  yjsLineage: string | null;
  yjsFormat: number;
  trashedAt: Date | null;
}

const EMPTY_BODIES = ['', '<p></p>', '<p><br></p>'];
const NONE = 'none';

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** @throws ADOPTION_OFF. Routes call it first, so that a switched-off server reads nothing. */
export function assertAdoptionOn(): void {
  if (!env.LIVE_ADOPTION_ENABLED) throw new Error('ADOPTION_OFF');
}

/** Lock the row until the end of the transaction, so that no writer moves it meanwhile. */
async function lockPage(
  tx: Prisma.TransactionClient,
  orgId: string,
  pageId: string
): Promise<LockedPage> {
  const rows = await tx.$queryRaw<LockedPage[]>`
    SELECT "id", "type", "syncState", "contentRevision", "htmlContent", "yjsState",
           "yjsLineage", "yjsFormat", "trashedAt"
    FROM "Page"
    WHERE "id" = ${pageId} AND "organizationId" = ${orgId}
    FOR UPDATE`;
  const page = rows[0];
  if (!page) throw new Error('PAGE_NOT_FOUND');
  if (page.trashedAt) throw new Error('PAGE_IN_TRASH');
  return page;
}

/** Only a document page or a canvas that is not SYNCED can be adopted. */
function assertAdoptable(page: { type: string; syncState: string; yjsFormat: number }): void {
  // The steps below read the state
  if (isEnvelopeState(page)) throw new Error(CONTENT_FORMAT_ERROR.code);
  if (page.type !== 'document' && page.type !== 'canvas') throw new Error('PAGE_NOT_ADOPTABLE');
  if (page.syncState === 'SYNCED') throw new Error('PAGE_ALREADY_SYNCED');
}

/** Whether a state holds a canvas element. */
function holdsCanvasElements(opened: Buffer | null): boolean {
  if (!opened) return false;
  const doc = readState(opened);
  try {
    const elements = footprint(doc).get('canvas-elements');
    return !!elements && (elements.keys.size > 0 || elements.length > 0);
  } finally {
    doc.destroy();
  }
}

/**
 * A canvas made through the web before 16/06/2026 and since is stored as type "document",
 * so the type alone does not tell. A page is a canvas when its type says so or when its
 * state holds an element. A canvas has no saved text: its state is its content.
 */
function isCanvasPage(page: { type: string }, opened: Buffer | null): boolean {
  return page.type === 'canvas' || holdsCanvasElements(opened);
}

/** A canvas takes the outcomes BOTH_EMPTY and ONLY_YJS only: the server state is the truth. */
const CANVAS_OUTCOMES: readonly AdoptionOutcome[] = ['BOTH_EMPTY', 'ONLY_YJS'];

/**
 * Lock the page, and check that it can be adopted from the revision the request names.
 * @throws PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_NOT_ADOPTABLE, AdoptionConflictError
 */
async function lockForAdoption(
  tx: Prisma.TransactionClient,
  orgId: string,
  pageId: string,
  expectedRevision: number
): Promise<LockedPage> {
  const page = await lockPage(tx, orgId, pageId);
  const conflict = () =>
    new AdoptionConflictError(page.contentRevision, page.syncState, page.yjsLineage);
  // Another member adopted it first: the answer names the page as it is now
  if (page.syncState === 'SYNCED') throw conflict();
  assertAdoptable(page);
  if (page.contentRevision !== expectedRevision) throw conflict();
  return page;
}

/** The stored state without the encryption at rest. */
function openStored(state: Uint8Array | null, orgId: string): Buffer | null {
  if (!state || state.byteLength === 0) return null;
  const buffer = Buffer.from(state);
  return isEncryptedYjsState(buffer) ? decryptYjsState(buffer, orgId) : buffer;
}

function digests(page: { htmlContent: string | null }, opened: Buffer | null) {
  return {
    stateDigest: opened ? sha256(opened) : NONE,
    htmlDigest: page.htmlContent === null ? NONE : sha256(page.htmlContent),
  };
}

/**
 * The copies of a page that is not SYNCED, for the browser to compare. Needs the
 * right to edit: the state carries the readable body of an encrypted workspace.
 * @throws ADOPTION_OFF, CONTENT_FORMAT_NOT_SUPPORTED, PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_READ_ONLY, PAGE_ALREADY_SYNCED,
 *   PAGE_NOT_ADOPTABLE, PAGE_STATE_UNREADABLE
 */
export async function getContentState(
  orgId: string,
  pageId: string,
  userId: string
): Promise<ContentState> {
  assertAdoptionOn();
  const page = await prisma.page.findFirst({ where: { id: pageId, organizationId: orgId } });
  if (!page) throw new Error('PAGE_NOT_FOUND');
  if (page.trashedAt) throw new Error('PAGE_IN_TRASH');
  await assertCanChange(orgId, [pageId], userId);
  await assertReadableWorkspace(orgId);
  assertAdoptable(page);

  let opened: Buffer | null;
  try {
    opened = openStored(page.yjsState, orgId);
  } catch {
    throw new Error('PAGE_STATE_UNREADABLE');
  }
  return {
    syncState: page.syncState as 'LEGACY' | 'NEEDS_CHOICE',
    contentRevision: page.contentRevision,
    yjsLineage: null,
    yjsState: opened ? opened.toString('base64') : null,
    ...digests(page, opened),
  };
}

/** What a Yjs document holds under each root type other than the body. */
function footprint(doc: Y.Doc): Map<string, { keys: Set<string>; length: number }> {
  const found = new Map<string, { keys: Set<string>; length: number }>();
  for (const [name, type] of doc.share) {
    if (name === 'default') continue;
    const keys = new Set<string>();
    let length = 0;
    for (const [key, item] of type._map) if (!item.deleted) keys.add(key);
    for (let item = type._start; item; item = item.right) if (!item.deleted) length += item.length;
    found.set(name, { keys, length });
  }
  return found;
}

/** A Yjs state that applies whole, on an empty document. */
function readState(bytes: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
  } catch {
    doc.destroy();
    throw new Error('ADOPTION_REFUSED');
  }
  if (doc.store.pendingStructs || doc.store.pendingDs) {
    doc.destroy();
    throw new Error('ADOPTION_REFUSED');
  }
  return doc;
}

/**
 * Whether the body holds anything: text, or a block that is not an empty paragraph. The
 * editor keeps one empty paragraph in a page with no text, so that one is no body.
 */
function hasBody(doc: Y.Doc): boolean {
  return doc
    .getXmlFragment('default')
    .toArray()
    .some((child) => {
      if (child instanceof Y.XmlText) return child.length > 0;
      return !(
        child instanceof Y.XmlElement &&
        child.nodeName === 'paragraph' &&
        child.length === 0
      );
    });
}

/**
 * The checks that the server can make on the state of an ONLY_HTML or CHOICE result.
 * ONLY_HTML: the old state has no body. CHOICE: it has one, and the member's result
 * replaces it, so only the parts beside the body must stay.
 */
function assertBuiltState(input: Buffer, old: Buffer | null, outcome: AdoptionOutcome): void {
  const next = readState(input);
  const previous = old ? readState(old) : null;
  try {
    // The page has saved text, so a result with no body is wrong
    if (!hasBody(next)) throw new Error('ADOPTION_REFUSED');
    if (previous) {
      // The frozen copy has no body (that is what ONLY_HTML says); anything else must stay
      if (outcome === 'ONLY_HTML' && hasBody(previous)) throw new Error('ADOPTION_REFUSED');
      const kept = footprint(next);
      for (const [name, was] of footprint(previous)) {
        const now = kept.get(name);
        if (!now || now.length < was.length || [...was.keys].some((key) => !now.keys.has(key))) {
          throw new Error('ADOPTION_REFUSED');
        }
      }
    }
  } finally {
    next.destroy();
    previous?.destroy();
  }
}

/** What the locked row says about the two copies, as far as the server can read them. */
interface RowFacts {
  yjsHasBody: boolean;
  /** No saved text, or a text that is plainly empty. An envelope cannot be read, so it is not blank. */
  htmlBlank: boolean;
  hasHtml: boolean;
  encrypted: boolean;
}

/** For each outcome: whether the stored copies back it. */
const OUTCOME_RULES: Record<AdoptionOutcome, (facts: RowFacts) => boolean> = {
  // Nothing in the saved text may be replaced, and the state must hold a body
  ONLY_YJS: ({ htmlBlank, yjsHasBody }) => htmlBlank && yjsHasBody,
  ONLY_HTML: ({ htmlBlank, yjsHasBody }) => !htmlBlank && !yjsHasBody,
  EQUAL: ({ hasHtml, yjsHasBody }) => hasHtml && yjsHasBody,
  // Both copies hold a body: a choice between them has two copies to store
  CHOICE: ({ htmlBlank, yjsHasBody }) => !htmlBlank && yjsHasBody,
  // An envelope cannot be read: the browser vouched for it
  BOTH_EMPTY: ({ htmlBlank, yjsHasBody, encrypted }) => !yjsHasBody && (encrypted || htmlBlank),
};

/**
 * A canvas has no saved text: text beside its elements is a copy this step cannot judge.
 * ONLY_YJS names a canvas that holds elements, BOTH_EMPTY one that holds none.
 */
function assertCanvasOutcome(
  outcome: AdoptionOutcome,
  htmlBlank: boolean,
  opened: Buffer | null
): void {
  if (!CANVAS_OUTCOMES.includes(outcome) || !htmlBlank) throw new Error('PAGE_NOT_ADOPTABLE');
  if ((outcome === 'ONLY_YJS') !== holdsCanvasElements(opened)) throw new Error('ADOPTION_REFUSED');
}

/** The server's own state must back the outcome, where it can be read. */
function assertOutcomeMatchesRow(
  outcome: AdoptionOutcome,
  page: LockedPage,
  opened: Buffer | null,
  encrypted: boolean
): void {
  // Own keys only: the outcome comes from the request, so "constructor" must not resolve
  const rule = Object.hasOwn(OUTCOME_RULES, outcome) ? OUTCOME_RULES[outcome] : undefined;
  if (!rule) throw new Error(`Unknown adoption outcome ${String(outcome)}`);
  const htmlBlank =
    page.htmlContent === null || (!encrypted && EMPTY_BODIES.includes(page.htmlContent));
  if (isCanvasPage(page, opened)) return assertCanvasOutcome(outcome, htmlBlank, opened);
  const facts: RowFacts = {
    yjsHasBody: opened !== null && stateHasBody(opened),
    htmlBlank,
    hasHtml: page.htmlContent !== null,
    encrypted,
  };
  if (!rule(facts)) throw new Error('ADOPTION_REFUSED');
}

function stateHasBody(state: Buffer): boolean {
  const doc = readState(state);
  try {
    return hasBody(doc);
  } finally {
    doc.destroy();
  }
}

/** A stored copy of what the adoption replaces, byte for byte. */
function backupRows(
  page: LockedPage,
  organizationId: string,
  userId: string,
  reason: 'ADOPTION' | 'CHOICE'
): Prisma.PageContentBackupCreateManyInput[] {
  const rows: Prisma.PageContentBackupCreateManyInput[] = [];
  const base = {
    organizationId,
    pageId: page.id,
    reason,
    createdById: userId,
  };
  if (page.htmlContent !== null && page.htmlContent !== '') {
    const payload = Buffer.from(page.htmlContent, 'utf8');
    rows.push({
      ...base,
      kind: 'SERVER_HTML',
      payloadFormat: isSealedContent(page.htmlContent) ? 'HTML_ENVELOPE' : 'HTML_PLAIN',
      payload,
      contentHash: sha256(payload),
    });
  }
  if (page.yjsState && page.yjsState.byteLength > 0) {
    const payload = Buffer.from(page.yjsState);
    rows.push({
      ...base,
      kind: 'SERVER_YJS',
      payloadFormat: isEncryptedYjsState(payload) ? 'YJS_LDYE' : 'YJS_PLAIN',
      payload,
      contentHash: sha256(payload),
    });
  }
  return rows;
}

function requestHashOf(input: AdoptionInput): string {
  return hashRequest(
    input.outcome,
    String(input.expectedRevision),
    input.stateDigest,
    input.htmlDigest,
    input.yjsState ?? '',
    input.htmlContent ?? '',
    // A request with no number keeps the hash that it had before there were numbers
    ...(input.keyEpoch === undefined ? [] : [String(input.keyEpoch)])
  );
}

function decodeState(input: AdoptionInput): Buffer | null {
  const sendsState = input.outcome === 'ONLY_HTML' || input.outcome === 'CHOICE';
  // Negative space: the saved text travels with a CHOICE and with nothing else
  if ((input.outcome === 'CHOICE') !== (input.htmlContent !== undefined)) {
    throw new Error('ADOPTION_REFUSED');
  }
  if (
    input.htmlContent !== undefined &&
    Buffer.byteLength(input.htmlContent) > env.ADOPTION_MAX_BYTES
  ) {
    throw new Error('ADOPTION_TOO_LARGE');
  }
  if (!sendsState) {
    // Negative space: the browser sends no bytes for these outcomes
    if (input.yjsState !== undefined) throw new Error('ADOPTION_REFUSED');
    return null;
  }
  if (!input.yjsState) throw new Error('ADOPTION_REFUSED');
  const bytes = Buffer.from(input.yjsState, 'base64');
  if (bytes.byteLength === 0 || bytes.toString('base64') !== input.yjsState) {
    throw new Error('ADOPTION_REFUSED');
  }
  if (bytes.byteLength > env.ADOPTION_MAX_BYTES) throw new Error('ADOPTION_TOO_LARGE');
  return bytes;
}

/** The columns that an adoption writes, and the search text it makes (plain workspaces only). */
function buildUpdate(args: {
  input: AdoptionInput;
  userId: string;
  orgId: string;
  isEncrypted: boolean;
  opened: Buffer | null;
  clientState: Buffer | null;
}): { data: Prisma.PageUncheckedUpdateInput; plain: string | undefined } {
  const { input, userId, orgId, isEncrypted, opened, clientState } = args;
  const data: Prisma.PageUncheckedUpdateInput = {
    syncState: 'SYNCED',
    yjsLineage: randomUUID(),
    contentRevision: { increment: 1 },
    updatedById: userId,
  };
  if (clientState) {
    data.yjsState = (isEncrypted
      ? encryptYjsState(clientState, orgId)
      : clientState) as unknown as Uint8Array<ArrayBuffer>;
  }
  let plain: string | undefined;
  const plainSource =
    input.outcome === 'ONLY_YJS' ? opened : input.outcome === 'CHOICE' ? clientState : null;
  if (!isEncrypted && plainSource) {
    const doc = readState(plainSource);
    plain = yjsDocToText(doc);
    doc.destroy();
    data.plainContent = plain;
  }
  if (input.outcome === 'CHOICE') {
    data.htmlContent = input.htmlContent as string;
    if (isEncrypted) data.htmlKeyEpoch = input.keyEpoch ?? FIRST_KEY_EPOCH;
    data.htmlFromYjs = true;
  }
  // Guard the invariant: an adopted page holds some state or none by choice
  if ((input.outcome === 'ONLY_HTML' || input.outcome === 'CHOICE') && !data.yjsState) {
    throw new Error(`Invariant broken: ${input.outcome} without a state`);
  }
  return { data, plain };
}

/**
 * Make the page SYNCED, once per Idempotency-Key. One transaction under a lock on the
 * page row. A repeat of a request that worked gets the first answer and stores nothing.
 * @throws ADOPTION_OFF, PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_READ_ONLY, PAGE_NOT_ADOPTABLE,
 *   CONTENT_FORMAT_NOT_SUPPORTED, PAGE_ALREADY_SYNCED, ADOPTION_REFUSED, ADOPTION_TOO_LARGE, IDEMPOTENCY_KEY_REUSED,
 *   ADOPTION_IN_PROGRESS, AdoptionConflictError, KeyEpochError
 */
export async function adoptPage(
  orgId: string,
  pageId: string,
  userId: string,
  input: AdoptionInput
): Promise<AdoptionResult> {
  assertAdoptionOn();
  // Permission before anything is read from the request
  await assertCanChange(orgId, [pageId], userId);
  const clientState = decodeState(input);

  const target: IdempotencyTarget = {
    organizationId: orgId,
    scope: `page-adoption:${pageId}`,
    key: input.idempotencyKey,
  };
  // Before the state check: a replay meets a SYNCED page and must get the first answer
  const claim = await claimIdempotencyKey(target, requestHashOf(input));
  if (claim.outcome === 'replay') return claim.body as AdoptionResult;
  if (claim.outcome === 'mismatch') throw new Error('IDEMPOTENCY_KEY_REUSED');
  if (claim.outcome === 'in_progress') throw new Error('ADOPTION_IN_PROGRESS');

  let result: AdoptionResult;
  let plainContent: string | undefined;
  let encrypted: boolean;
  try {
    ({ result, plainContent, encrypted } = await prisma.$transaction(async (tx) => {
      // Before the lock of the page: an upgrade takes them in this order too
      const { isEncrypted, envelope, keyEpoch } = await holdWorkspace(tx, orgId);
      const page = await lockForAdoption(tx, orgId, pageId, input.expectedRevision);
      if (envelope) throw new Error(CONTENT_FORMAT_ERROR.code);
      if (
        isEncrypted &&
        input.htmlContent !== undefined &&
        (input.keyEpoch ?? FIRST_KEY_EPOCH) !== keyEpoch
      ) {
        throw new KeyEpochError(keyEpoch);
      }
      const opened = openStored(page.yjsState, orgId);
      const seen = digests(page, opened);
      // A writer that does not raise the revision still cannot slip a copy past this
      if (seen.stateDigest !== input.stateDigest || seen.htmlDigest !== input.htmlDigest) {
        throw new AdoptionConflictError(page.contentRevision, page.syncState, page.yjsLineage);
      }

      assertOutcomeMatchesRow(input.outcome, page, opened, isEncrypted);
      if (clientState) assertBuiltState(clientState, opened, input.outcome);
      // The text must be in the form that the workspace stores
      if (input.htmlContent !== undefined && isSealedContent(input.htmlContent) !== isEncrypted) {
        throw new Error('ADOPTION_REFUSED');
      }

      // Before any change: every copy that the adoption could replace
      const backups = backupRows(
        page,
        orgId,
        userId,
        input.outcome === 'CHOICE' ? 'CHOICE' : 'ADOPTION'
      );
      if (backups.length > 0) {
        await tx.pageContentBackup.createMany({ data: backups, skipDuplicates: true });
      }

      const { data, plain: nextPlain } = buildUpdate({
        input,
        userId,
        orgId,
        isEncrypted,
        opened,
        clientState,
      });

      const updated = await tx.page.update({ where: { id: pageId }, data });
      const answer: AdoptionResult = {
        syncState: 'SYNCED',
        yjsLineage: updated.yjsLineage as string,
        contentRevision: updated.contentRevision,
      };
      await markIdempotencySucceeded(tx, target, 200, answer);
      return { result: answer, plainContent: nextPlain, encrypted: isEncrypted };
    }));
  } catch (error) {
    await releaseIdempotencyKey(target).catch(() => undefined);
    throw error;
  }

  const page = await prisma.page.findUnique({ where: { id: pageId } });
  if (page) announcePageUpdate(page, encrypted, plainContent);
  logAudit({
    action: 'PAGE_UPDATED',
    userId,
    organizationId: orgId,
    resourceType: 'page',
    resourceId: pageId,
    metadata: { adoption: input.outcome },
  });
  return result;
}

/**
 * LEGACY to NEEDS_CHOICE: the two copies differ, and a member has to choose. No content
 * changes and the revision stays, so the saved-text path of the opener goes on.
 * Repeating it on a page that already waits is not an error.
 * @throws ADOPTION_OFF, PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_READ_ONLY, PAGE_NOT_ADOPTABLE,
 *   CONTENT_FORMAT_NOT_SUPPORTED, PAGE_ALREADY_SYNCED, AdoptionConflictError
 */
export async function markNeedsChoice(
  orgId: string,
  pageId: string,
  userId: string,
  expectedRevision: number
): Promise<{ syncState: 'NEEDS_CHOICE'; contentRevision: number }> {
  assertAdoptionOn();
  await assertCanChange(orgId, [pageId], userId);
  return prisma.$transaction(async (tx) => {
    const page = await lockForAdoption(tx, orgId, pageId, expectedRevision);
    await assertReadableWorkspace(orgId, tx);
    // A canvas is never put to a choice: its copies are united
    if (isCanvasPage(page, openStored(page.yjsState, orgId))) {
      throw new Error('PAGE_NOT_ADOPTABLE');
    }
    if (page.syncState !== 'NEEDS_CHOICE') {
      await tx.page.update({ where: { id: pageId }, data: { syncState: 'NEEDS_CHOICE' } });
    }
    return { syncState: 'NEEDS_CHOICE' as const, contentRevision: page.contentRevision };
  });
}
