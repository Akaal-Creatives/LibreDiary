/**
 * Text and marks that exist only on this device, for a page that is live (SYNCED): the device
 * copy that was made before the page was live, and drafts of edits that the server never took.
 * They share no history with the live document, so they are only read, on detached documents,
 * and never loaded into it. What the member chooses goes into the live document as ordinary
 * edits (apply-blocks.ts and unite-maps.ts).
 *
 * The order is fixed: the server keeps the copy first, the page changes second, and the copy
 * leaves the device last, and only when every chosen part was found in the page.
 */
import type * as Y from 'yjs';
import { encodeStateAsUpdate } from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { pagesService, type DeviceCopyRequest } from './pages.service';
import type { WorkspaceKey } from './workspace-key';
import { blockEntriesOfHtml, blockEntriesOfYjs, footprint, type BlockEntry } from './content-merge';
import { ANNOTATION_MAPS, CANVAS_MAP } from './unite-maps';
import { toBase64 } from './page-adoption';
import { useEncryption } from '@/composables/useEncryption';
import {
  sealAndSend,
  workspaceKeyState,
  WorkspaceLockedError,
} from '@/composables/useWorkspaceCipher';

export type HeldSource =
  { kind: 'device'; doc: Y.Doc } | { kind: 'draft'; id: string; html: string; revision?: number };

export interface HeldAnalysis {
  source: HeldSource;
  /** The blocks of the copy. */
  entries: BlockEntry[];
  /** A device copy: every block is in the page already. A draft: it equals the page. */
  textNothingNew: boolean;
  /** The copy holds annotations, PDF marks or canvas elements. */
  hasMarks: boolean;
  /** Text and marks are both in the page: the copy can go with no question. */
  nothingNew: boolean;
  /**
   * A device copy was made on an editor that started blank, so it is often only what the
   * member typed there. It is never shown as a full version of the page.
   */
  partial: boolean;
  /** A draft only: no one changed the page after it was written. */
  unchangedSince: boolean;
}

const MARK_ROOTS: ReadonlySet<string> = new Set([CANVAS_MAP, ...ANNOTATION_MAPS]);

/** Whether a document holds canvas elements, annotations or PDF marks. */
export function holdsMarks(doc: Y.Doc): boolean {
  return [...footprint(doc).keys()].some((name) => MARK_ROOTS.has(name));
}

/**
 * Look at a copy against the page as it is now. `pageRevision` is the revision of the page
 * now. A draft names the revision it started from, and the adoption raised it by one: when the
 * two differ by exactly one, nothing else changed the page in between.
 * @throws UnmergeableError when the copy cannot be read as blocks
 */
export function analyseHeld(
  source: HeldSource,
  schema: Schema,
  liveEntries: readonly BlockEntry[],
  pageRevision: number
): HeldAnalysis {
  const entries =
    source.kind === 'device'
      ? blockEntriesOfYjs(source.doc, schema)
      : blockEntriesOfHtml(source.html, schema);
  const inPage = new Set(liveEntries.map((entry) => entry.key));
  // A device copy is a part of the page, so a part that is in the page holds nothing new. A draft
  // is a whole body: one that leaves blocks out or has them in another order is a change that
  // the member must see, so only an equal draft goes with no question.
  const textNothingNew =
    source.kind === 'device'
      ? entries.every((entry) => inPage.has(entry.key))
      : entries.length === liveEntries.length &&
        entries.every((entry, i) => entry.key === liveEntries[i]?.key);
  const hasMarks =
    source.kind === 'device' &&
    [...footprint(source.doc).keys()].some((name) => MARK_ROOTS.has(name));
  return {
    source,
    entries,
    textNothingNew,
    hasMarks,
    nothingNew: textNothingNew && !hasMarks,
    partial: source.kind === 'device',
    unchangedSince:
      source.kind === 'draft' &&
      source.revision !== undefined &&
      pageRevision === source.revision + 1,
  };
}

const encoder = new TextEncoder();

/** A hash of the content that only a holder of the workspace key can make (HKDF, then HMAC-SHA-256). */
export async function keyedHash(workspaceKey: Uint8Array, content: Uint8Array): Promise<string> {
  const base = await crypto.subtle.importKey('raw', workspaceKey as BufferSource, 'HKDF', false, [
    'deriveKey',
  ]);
  const hmacKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(),
      info: encoder.encode('librediary/held-copy-hash/v1'),
    },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', hmacKey, content as BufferSource);
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

const BROWSERS: readonly (readonly [string, string])[] = [
  ['Edg/', 'Edge'],
  ['OPR/', 'Opera'],
  ['Firefox/', 'Firefox'],
  ['Chrome/', 'Chrome'],
  ['Safari/', 'Safari'],
];

/** A name for this device, such as "Firefox, 06/12/2026", for the member to know the copy by. */
export function deviceLabel(userAgent: string, now: Date): string {
  const browser = BROWSERS.find(([mark]) => userAgent.includes(mark))?.[1] ?? 'Browser';
  const day = String(now.getUTCDate()).padStart(2, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${browser}, ${day}/${month}/${now.getUTCFullYear()}`.slice(0, 80);
}

const plainOf = (source: HeldSource): Uint8Array =>
  source.kind === 'device' ? encodeStateAsUpdate(source.doc) : encoder.encode(source.html);

type SealedCopy = Extract<DeviceCopyRequest, { keyEpoch: number }>;

/** The hash is keyed, so it is made again with each key. */
async function sealCopy(
  kind: HeldSource['kind'],
  plain: Uint8Array,
  key: WorkspaceKey,
  label: string
): Promise<SealedCopy> {
  const encryption = useEncryption();
  const contentHash = await keyedHash(key.key, plain);
  if (kind === 'device') {
    const { sealed, keyEpoch } = await encryption.encryptBinary(plain, key);
    return {
      format: 'YJS_CLIENT_ENCRYPTED',
      payload: toBase64(sealed),
      deviceLabel: label,
      contentHash,
      keyEpoch,
    };
  }
  const { sealed, keyEpoch } = await encryption.encryptContent(
    new TextDecoder().decode(plain),
    key
  );
  return {
    format: 'HTML_ENVELOPE',
    payload: toBase64(encoder.encode(sealed)),
    deviceLabel: label,
    contentHash,
    keyEpoch,
  };
}

export interface KeepCopyOptions {
  reason?: DeviceCopyRequest['reason'];
  timeoutMs?: number;
  /** Called after the waits, right before the copy is sent. A throw stops it. */
  beforeSend?: () => void;
}

/**
 * Make the server keep this copy. In an encrypted workspace the browser seals it first.
 * @throws WorkspaceLockedError while the workspace is locked: nothing leaves the device
 *   unsealed. Else as sealAndSend(), or the error of the request
 */
export async function keepCopyOnServer(
  page: { orgId: string; pageId: string },
  source: HeldSource,
  { reason, timeoutMs, beforeSend }: KeepCopyOptions = {}
): Promise<void> {
  // Before the first wait: the document of the copy may be destroyed meanwhile
  const plain = plainOf(source);
  const label = deviceLabel(navigator.userAgent, new Date());
  const send = async (request: DeviceCopyRequest): Promise<void> => {
    beforeSend?.();
    await pagesService.storeDeviceCopy(
      page.orgId,
      page.pageId,
      { ...request, ...(reason && { reason }) },
      ...(timeoutMs === undefined ? [] : [{ timeoutMs }])
    );
  };
  const state = await workspaceKeyState(page.orgId);
  switch (state.kind) {
    case 'locked':
      throw new WorkspaceLockedError();
    case 'plain':
      return send({
        format: source.kind === 'device' ? 'YJS_PLAIN' : 'HTML_PLAIN',
        payload: toBase64(plain),
        deviceLabel: label,
      });
    case 'key':
      return sealAndSend<SealedCopy, void>(
        page.orgId,
        (key) => sealCopy(source.kind, plain, key, label),
        send
      );
    default: {
      const unknown: never = state;
      throw new Error(`Unknown workspace key state: ${JSON.stringify(unknown)}`);
    }
  }
}

export interface FinishCounts {
  /** Marks added to the page. */
  added: number;
  /** Marks that existed in two forms, so both are on the page. */
  doubled: number;
  /** Places of the text that changed while the member chose: nothing was written there. */
  skipped: number;
}

export interface FinishSteps {
  /** The server keeps the copy. Throws when it does not confirm. */
  keep: () => Promise<void>;
  /** The page changes, in the live document. */
  change: () => FinishCounts;
  /** The copy leaves the device. */
  remove: () => Promise<void>;
}

/**
 * Keep, change, remove, in this order. A step that fails stops the rest: a copy that the
 * server did not confirm changes nothing, and a change that failed removes nothing. A copy
 * with a place that was not found stays on the device: the member can compare again.
 */
export async function finishHeld(steps: FinishSteps): Promise<FinishCounts> {
  await steps.keep();
  const counts = steps.change();
  if (counts.skipped === 0) await steps.remove();
  return counts;
}
