/**
 * Import a Notion export (zip of Markdown or HTML pages) as organisation templates.
 *
 * Each top-level page becomes one template. Images in the zip are uploaded
 * through the files service. A database (CSV) linked from a page becomes a
 * table block, because a template holds page content only. Sub-pages are not
 * imported. Everything the import leaves out is listed in the result.
 */
import path from 'node:path';
import { prisma } from '../../../lib/prisma.js';
import { logger } from '../../../lib/logger.js';
import { logAudit } from '../../audit/audit.service.js';
import * as filesService from '../../files/files.service.js';
import { tiptapJsonToYjsState } from '../../../utils/tiptap-to-yjs.js';
import {
  claimIdempotencyKey,
  hashRequest,
  releaseIdempotencyKey,
  markIdempotencySucceeded,
  type IdempotencyTarget,
} from '../../../utils/idempotency.js';
import { readNotionZip } from './zip-reader.js';
import { parseCsv } from './csv.js';
import { notionHtmlToMarkdown } from './notion-html.js';
import { collectLinkTargets, notionMarkdownToTiptap, type AssetRef } from './notion-markdown.js';

const MAX_IMPORTED_PAGES = 25;
const MAX_IMPORTED_IMAGES = 200;
/** A larger page is left out: Markdown and HTML parsing time grows with size. */
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const IMPORTED_CATEGORY = 'Other';

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export type NotionImportErrorCode =
  | 'ENCRYPTED_ORG'
  | 'NO_PAGES'
  | 'TOO_MANY_PAGES'
  | 'TOO_MANY_IMAGES'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IMPORT_IN_PROGRESS';

export class NotionImportError extends Error {
  constructor(
    public readonly code: NotionImportErrorCode,
    message: string
  ) {
    super(message);
    this.name = code;
  }
}

export interface ImportedTemplate {
  id: string;
  name: string;
}

export interface NotionImportResult {
  templates: ImportedTemplate[];
  summary: {
    pages: number;
    images: number;
    tables: number;
    /** What was left out, with how often, e.g. { "sub-page": 3 }. */
    skipped: Record<string, number>;
  };
}

const HEX = /^[0-9a-f]{32}$/i;

/** "Weekly plan 1a2b…(32 hex).md" -> "Weekly plan" */
export function pageNameFromPath(entry: string): string {
  const stem = path.posix.basename(entry).replace(/\.(md|html)$/i, '');
  const space = stem.lastIndexOf(' ');
  const named = space > 0 && HEX.test(stem.slice(space + 1)) ? stem.slice(0, space) : stem;
  return named.trim() || 'Imported page';
}

function isPage(name: string): boolean {
  return /\.(md|html)$/i.test(name);
}

function depth(name: string): number {
  return name.split('/').length - 1;
}

/** Resolve a link target written in a page to an entry name in the zip. */
function resolveEntry(pageEntry: string, href: string): string | null {
  const target = href.split('#')[0]!.split('?')[0]!;
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return null;
  }
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(pageEntry), decoded));
  return joined.startsWith('../') || joined.startsWith('/') ? null : joined;
}

/** Notion writes both `DB.csv` (current view) and `DB_all.csv` (every row). Prefer every row. */
function csvEntry(files: Map<string, Uint8Array>, entry: string): string {
  const all = entry.replace(/\.csv$/i, '_all.csv');
  return files.has(all) ? all : entry;
}

interface Upload {
  id: string;
  url: string;
}

interface PreparedPage {
  name: string;
  doc: ReturnType<typeof notionMarkdownToTiptap>['doc'];
}

class Importer {
  readonly uploads = new Map<string, Upload>();
  readonly skipped: Record<string, number> = {};
  tables = 0;
  private readonly decoder = new TextDecoder('utf-8');

  constructor(
    private readonly orgId: string,
    private readonly userId: string,
    private readonly files: Map<string, Uint8Array>
  ) {}

  skip(what: string): void {
    this.skipped[what] = (this.skipped[what] ?? 0) + 1;
  }

  text(entry: string): string {
    return this.decoder.decode(this.files.get(entry)!);
  }

  async uploadImagesFor(pageEntry: string, markdown: string): Promise<void> {
    for (const href of collectLinkTargets(markdown)) {
      const entry = resolveEntry(pageEntry, href);
      if (!entry || this.uploads.has(entry) || !this.files.has(entry)) continue;
      const mimeType = IMAGE_TYPES[path.posix.extname(entry).toLowerCase()];
      if (!mimeType) continue;
      if (this.uploads.size >= MAX_IMPORTED_IMAGES) {
        throw new NotionImportError(
          'TOO_MANY_IMAGES',
          `The export holds more than ${MAX_IMPORTED_IMAGES} images`
        );
      }
      const data = this.files.get(entry)!;
      const file = await filesService.uploadFile(this.orgId, this.userId, {
        buffer: Buffer.from(data),
        originalName: path.posix.basename(entry),
        mimeType,
        size: data.length,
      });
      this.uploads.set(entry, { id: file.id, url: file.url ?? '' });
      if (!file.url) throw new Error(`Uploaded file ${file.id} has no URL`);
    }
  }

  resolve(pageEntry: string, href: string): AssetRef {
    const entry = resolveEntry(pageEntry, href);
    if (!entry) return { kind: 'missing' };
    const upload = this.uploads.get(entry);
    if (upload) return { kind: 'image', src: upload.url };
    if (/\.csv$/i.test(entry)) {
      const source = csvEntry(this.files, entry);
      if (!this.files.has(source)) return { kind: 'missing' };
      const rows = parseCsv(this.text(source));
      if (rows.length > 0) this.tables += 1;
      return { kind: 'table', rows };
    }
    if (isPage(entry)) return { kind: 'page' };
    return { kind: 'missing' };
  }

  /** Convert an HTML page, or skip it (undefined) if the HTML converter fails on it. */
  private readHtml(entry: string): ReturnType<typeof notionHtmlToMarkdown> | undefined {
    try {
      return notionHtmlToMarkdown(this.text(entry));
    } catch (err) {
      logger.warn({ err, entry }, '[notion-import] HTML page could not be converted');
      this.skip('unreadable HTML page');
      return undefined;
    }
  }

  async prepare(entry: string): Promise<PreparedPage | null> {
    const isHtml = /\.html$/i.test(entry);
    const source = isHtml ? this.readHtml(entry) : null;
    if (source === undefined) return null;
    const markdown = source ? source.markdown : this.text(entry);
    await this.uploadImagesFor(entry, markdown);
    const page = notionMarkdownToTiptap(markdown, {
      resolve: (href) => this.resolve(entry, href),
      skip: (what) => this.skip(what),
    });
    const name = (source?.title ?? page.title ?? pageNameFromPath(entry)).slice(0, 200);
    return { name, doc: page.doc };
  }

  /** Remove uploads after a failed import. A failed delete is logged, not hidden. */
  async discardUploads(): Promise<void> {
    for (const upload of this.uploads.values()) {
      await filesService.deleteFile(this.orgId, upload.id, this.userId).catch((err: unknown) => {
        logger.error(err, '[notion-import] could not delete upload %s', upload.id);
      });
    }
  }
}

function selectPages(files: Map<string, Uint8Array>, importer: Importer): string[] {
  const pages = [...files.keys()].filter(isPage);
  if (pages.length === 0) {
    throw new NotionImportError('NO_PAGES', 'The zip holds no Markdown or HTML pages');
  }
  const top = Math.min(...pages.map(depth));
  const selected: string[] = [];
  for (const page of pages.sort()) {
    if (depth(page) !== top) importer.skip('sub-page');
    else if (files.get(page)!.length > MAX_PAGE_BYTES) importer.skip('page over 5 MB');
    else selected.push(page);
  }
  if (selected.length === 0) {
    throw new NotionImportError('NO_PAGES', 'The zip holds no page small enough to import');
  }
  if (selected.length > MAX_IMPORTED_PAGES) {
    throw new NotionImportError(
      'TOO_MANY_PAGES',
      `The export holds ${selected.length} top-level pages; the most is ${MAX_IMPORTED_PAGES}`
    );
  }
  return selected;
}

async function runImport(
  orgId: string,
  userId: string,
  zip: Uint8Array,
  target: IdempotencyTarget
): Promise<NotionImportResult> {
  const files = readNotionZip(zip);
  const importer = new Importer(orgId, userId, files);
  try {
    const prepared: PreparedPage[] = [];
    for (const entry of selectPages(files, importer)) {
      const page = await importer.prepare(entry);
      if (page) prepared.push(page);
    }
    if (prepared.length === 0) {
      throw new NotionImportError('NO_PAGES', 'No page in the zip could be read');
    }

    const created = await prisma.$transaction(async (tx) => {
      const templates: ImportedTemplate[] = [];
      for (const page of prepared) {
        const t = await tx.template.create({
          data: {
            organizationId: orgId,
            createdById: userId,
            name: page.name,
            description: 'Imported from Notion',
            category: IMPORTED_CATEGORY,
            yjsState: new Uint8Array(tiptapJsonToYjsState(page.doc)),
          },
          select: { id: true, name: true },
        });
        templates.push(t);
      }
      const result: NotionImportResult = {
        templates,
        summary: {
          pages: templates.length,
          images: importer.uploads.size,
          tables: importer.tables,
          skipped: importer.skipped,
        },
      };
      await markIdempotencySucceeded(tx, target, 201, result);
      return result;
    });
    return created;
  } catch (error) {
    await importer.discardUploads();
    throw error;
  }
}

export interface NotionImportResponse {
  status: number;
  body: NotionImportResult;
}

/**
 * Run the import once per Idempotency-Key. A repeat with the same key and the
 * same zip replays the first response and uploads nothing.
 */
export async function importNotionTemplates(
  orgId: string,
  userId: string,
  zip: Uint8Array,
  idempotencyKey: string
): Promise<NotionImportResponse> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { isEncrypted: true },
  });
  if (!org)
    throw new Error(`importNotionTemplates: organisation ${orgId} not found after access check`);
  if (org.isEncrypted) {
    throw new NotionImportError(
      'ENCRYPTED_ORG',
      'Notion import is not available in an end-to-end encrypted workspace'
    );
  }

  const target: IdempotencyTarget = {
    organizationId: orgId,
    scope: `notion-import:${userId}`,
    key: idempotencyKey,
  };
  const claim = await claimIdempotencyKey(target, hashRequest(zip));
  switch (claim.outcome) {
    case 'replay':
      return { status: claim.status, body: claim.body as NotionImportResult };
    case 'mismatch':
      throw new NotionImportError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different file'
      );
    case 'in_progress':
      throw new NotionImportError('IMPORT_IN_PROGRESS', 'This import is still running');
    case 'run':
      break;
    default:
      throw new Error(`Unknown claim outcome ${JSON.stringify(claim satisfies never)}`);
  }

  try {
    const body = await runImport(orgId, userId, zip, target);
    logAudit({
      action: 'TEMPLATE_CREATED',
      userId,
      organizationId: orgId,
      resourceType: 'template',
      resourceId: body.templates[0]?.id ?? '',
      metadata: { source: 'notion', count: body.templates.length },
    });
    return { status: 201, body };
  } catch (error) {
    await releaseIdempotencyKey(target);
    throw error;
  }
}
