import { FIRST_KEY_EPOCH, holdWorkspace, KeyEpochError } from '../../utils/key-epoch.js';
import { prisma } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { logAudit } from '../audit/audit.service.js';
import { CONTENT_FORMAT_ENVELOPE, isSealedContent } from '@librediary/shared/utils';
import { env } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { flushLoadedDocument } from '../collaboration/hocuspocus.js';
import { assertNewEnvelope } from '../collaboration/envelope-guard.js';
import {
  CONTENT_FORMAT_ERROR,
  assertFormat,
  isEnvelopeState,
  isEnvelopeWorkspace,
  newLiveHistory,
} from '../../utils/content-format.js';
import { htmlToText } from '../../utils/html-to-text.js';

// ===========================================
// TYPES
// ===========================================

export interface CreateTemplateInput {
  name: string;
  description?: string;
  icon?: string;
  category?: string;
}

export interface UpdateTemplateInput {
  name?: string;
  description?: string | null;
  icon?: string | null;
  category?: string | null;
}

export interface GetTemplatesOptions {
  category?: string;
  search?: string;
}

export interface CreatePageFromTemplateInput {
  title?: string;
  parentId?: string | null;
  /**
   * The content of a built-in template as an envelope document, made by the browser: for a
   * workspace whose pages are such documents. The server cannot seal it, and must not store it
   * readable.
   */
  sealedState?: Uint8Array;
  /** The number of the workspace key that sealed sealedState. */
  keyEpoch?: number;
}

// ===========================================
// TEMPLATE CRUD
// ===========================================

/**
 * Create a new template
 */
export async function createTemplate(orgId: string, userId: string, input: CreateTemplateInput) {
  const template = await prisma.template.create({
    data: {
      organizationId: orgId,
      createdById: userId,
      name: input.name,
      description: input.description,
      icon: input.icon,
      category: input.category,
    },
  });

  logAudit({
    action: 'TEMPLATE_CREATED',
    userId,
    organizationId: orgId,
    resourceType: 'template',
    resourceId: template.id,
    metadata: { name: input.name },
  });

  return template;
}

async function findPageToCopy(
  orgId: string,
  pageId: string,
  db: Prisma.TransactionClient = prisma
) {
  const page = await db.page.findFirst({ where: { id: pageId, organizationId: orgId } });
  if (!page) throw new Error('PAGE_NOT_FOUND');
  if (page.trashedAt) throw new Error('PAGE_IN_TRASH');
  return page;
}

/**
 * Create a template from an existing page
 * @throws PAGE_NOT_FOUND, PAGE_IN_TRASH, PAGE_FLUSH_FAILED, CONTENT_FORMAT_NOT_SUPPORTED
 */
export async function createTemplateFromPage(
  orgId: string,
  userId: string,
  pageId: string,
  input?: Partial<CreateTemplateInput>
) {
  const source = await findPageToCopy(orgId, pageId);
  // The stored entries of a page can be behind its open document. Not in a readable workspace:
  // there a page from the template shows the saved text, which a newer state would not match
  if (source.syncState === 'SYNCED' && source.yjsLineage && (await isEnvelopeWorkspace(orgId))) {
    await flushLoadedDocument({
      organizationId: orgId,
      pageId,
      lineage: source.yjsLineage,
      userId,
    });
  }

  return prisma.$transaction(async (tx) => {
    const { envelope } = await holdWorkspace(tx, orgId);
    // After the hold: an upgrade can convert the page until then
    const page = await findPageToCopy(orgId, pageId, tx);
    assertFormat(page, envelope);
    return tx.template.create({
      data: {
        organizationId: orgId,
        createdById: userId,
        name: input?.name ?? page.title,
        description: input?.description,
        icon: input?.icon ?? page.icon,
        category: input?.category,
        yjsState: page.yjsState,
        yjsFormat: page.yjsFormat,
        htmlKeyEpoch: page.htmlKeyEpoch,
        yjsKeyEpoch: page.yjsKeyEpoch,
        htmlContent: page.htmlContent,
      },
    });
  });
}

/**
 * Get all templates for an organisation (excludes yjsState for performance)
 */
export async function getTemplates(orgId: string, options?: GetTemplatesOptions) {
  const where: Record<string, unknown> = { organizationId: orgId };

  if (options?.category) {
    where.category = options.category;
  }

  if (options?.search) {
    where.name = { contains: options.search, mode: 'insensitive' };
  }

  return prisma.template.findMany({
    where,
    select: {
      id: true,
      organizationId: true,
      name: true,
      description: true,
      icon: true,
      category: true,
      isBuiltIn: true,
      createdById: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: [{ isBuiltIn: 'desc' }, { name: 'asc' }],
  });
}

/**
 * Get a single template by ID
 */
export async function getTemplate(
  orgId: string,
  templateId: string,
  db: Prisma.TransactionClient = prisma
) {
  const template = await db.template.findFirst({
    where: {
      id: templateId,
      organizationId: orgId,
    },
  });

  if (!template) {
    throw new Error('TEMPLATE_NOT_FOUND');
  }

  return template;
}

/**
 * Update a template
 */
export async function updateTemplate(
  orgId: string,
  templateId: string,
  input: UpdateTemplateInput
) {
  const template = await prisma.template.findFirst({
    where: {
      id: templateId,
      organizationId: orgId,
    },
  });

  if (!template) {
    throw new Error('TEMPLATE_NOT_FOUND');
  }

  return prisma.template.update({
    where: { id: templateId },
    data: {
      ...(input.name !== undefined && { name: input.name }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.icon !== undefined && { icon: input.icon }),
      ...(input.category !== undefined && { category: input.category }),
    },
  });
}

/**
 * Delete a template (blocks built-in deletion)
 */
export async function deleteTemplate(orgId: string, templateId: string) {
  const template = await prisma.template.findFirst({
    where: {
      id: templateId,
      organizationId: orgId,
    },
  });

  if (!template) {
    throw new Error('TEMPLATE_NOT_FOUND');
  }

  if (template.isBuiltIn) {
    throw new Error('CANNOT_DELETE_BUILTIN');
  }

  await prisma.template.delete({
    where: { id: templateId },
  });

  logAudit({
    action: 'TEMPLATE_DELETED',
    organizationId: orgId,
    resourceType: 'template',
    resourceId: templateId,
    metadata: { name: template.name },
  });
}

/**
 * The saved text of a template for a new page. A template saved before the
 * workspace was encrypted (or made plain) has the other stored form, which the
 * browser cannot show: the new page then gets the state only.
 */
function savedTextFor(encrypted: boolean, htmlContent: string | null) {
  if (htmlContent === null) return { htmlContent: null };
  if (htmlContent !== '' && isSealedContent(htmlContent) !== encrypted) {
    return { htmlContent: null };
  }
  // The server never derives plain text in an encrypted workspace
  return encrypted ? { htmlContent } : { htmlContent, plainContent: htmlToText(htmlContent) };
}

/**
 * The stored state of a built-in template, for a browser that seals it. It is public content.
 * @throws TEMPLATE_NOT_FOUND, TEMPLATE_NOT_BUILT_IN, TEMPLATE_STATE_NOT_FOUND
 */
export async function getBuiltInState(
  orgId: string,
  templateId: string
): Promise<{ state: string }> {
  const template = await getTemplate(orgId, templateId);
  if (!template.isBuiltIn) throw new Error('TEMPLATE_NOT_BUILT_IN');
  if (!template.yjsState || isEnvelopeState(template)) throw new Error('TEMPLATE_STATE_NOT_FOUND');
  return { state: Buffer.from(template.yjsState).toString('base64') };
}

/** @throws SEALED_STATE_REFUSED */
function checkSealedState(sealedState: Uint8Array): void {
  try {
    assertNewEnvelope(sealedState, {
      entryMaxBytes: env.E2EE_ENTRY_MAX_BYTES,
      documentMaxBytes: env.E2EE_DOCUMENT_MAX_BYTES,
    });
  } catch (error) {
    logger.warn(error, '[templates] refused the sealed state of a new page');
    throw new Error('SEALED_STATE_REFUSED', { cause: error });
  }
}

/**
 * Create a page from a template. The state of the template must have the format of the
 * workspace. For a built-in template, which is readable, the browser of a workspace with
 * envelope documents sends the state sealed.
 * @throws TEMPLATE_NOT_FOUND, CONTENT_FORMAT_NOT_SUPPORTED, SEALED_STATE_NOT_ALLOWED,
 *   SEALED_STATE_REFUSED
 */
export async function createPageFromTemplate(
  orgId: string,
  userId: string,
  templateId: string,
  input?: CreatePageFromTemplateInput
) {
  const sealedState = input?.sealedState;
  if (sealedState) checkSealedState(sealedState);

  return prisma.$transaction(async (tx) => {
    const org = await holdWorkspace(tx, orgId);
    // After the hold: an upgrade can convert the template until then
    const template = await getTemplate(orgId, templateId, tx);
    const { envelope } = org;
    let { yjsKeyEpoch } = template;
    if (sealedState) {
      if (!envelope || !template.isBuiltIn || isEnvelopeState(template)) {
        throw new Error('SEALED_STATE_NOT_ALLOWED');
      }
      yjsKeyEpoch = input.keyEpoch ?? FIRST_KEY_EPOCH;
      if (yjsKeyEpoch !== org.keyEpoch) throw new KeyEpochError(org.keyEpoch);
    } else {
      assertFormat(template, envelope);
      // The page would be live, and a live page takes its body from the entries: it would open
      // empty, and the first edit would write over the text
      if (envelope && !template.yjsState && template.htmlContent) {
        throw new Error(CONTENT_FORMAT_ERROR.code);
      }
    }

    return tx.page.create({
      data: {
        organizationId: orgId,
        createdById: userId,
        title: input?.title ?? template.name,
        icon: template.icon,
        parentId: input?.parentId ?? null,
        yjsState: sealedState ? new Uint8Array(sealedState) : template.yjsState,
        yjsFormat: sealedState ? CONTENT_FORMAT_ENVELOPE : template.yjsFormat,
        yjsKeyEpoch,
        htmlKeyEpoch: template.htmlKeyEpoch,
        // Nothing can adopt a page of such a workspace later
        ...(envelope && newLiveHistory()),
        ...savedTextFor(org.isEncrypted, template.htmlContent),
      },
    });
  });
}
