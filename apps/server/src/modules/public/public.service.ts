import { prisma } from '../../lib/prisma.js';
import type { PermissionLevel } from '../../generated/prisma/client.js';
import crypto from 'crypto';
import { logger } from '../../lib/logger.js';
import { signUploadPath } from '../../lib/upload-signing.js';

// ===========================================
// TYPES
// ===========================================

export interface PublicPage {
  id: string;
  title: string;
  htmlContent: string | null;
  isPublic: boolean;
  publicSlug: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: {
    id: string;
    name: string | null;
  } | null;
}

export interface SharedPage {
  id: string;
  title: string;
  htmlContent: string | null;
  icon: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: {
    id: string;
    name: string | null;
  } | null;
  permission: {
    level: PermissionLevel;
    expiresAt: Date | null;
  };
}

// ===========================================
// SIGNED UPLOAD URLS
// ===========================================

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A reader of a public or shared page has no session, so the page's own uploads get a
 * signed URL that works for a limited time. Only `src`/`href` values that are exactly an
 * upload of the page's organisation are signed: the server is never a signing oracle for
 * another organisation's files. Signed URLs are never stored.
 */
function signUploadUrls(html: string | null, organizationId: string): string | null {
  if (html === null) return null;
  const pattern = new RegExp(
    `(\\b(?:src|href)\\s*=\\s*)(["'])((?:https?://[^/"'\\s]+)?/uploads/${escapeRegExp(
      organizationId
    )}/([A-Za-z0-9_-]+(?:\\.[A-Za-z0-9]+)?))\\2`,
    'g'
  );
  const now = Date.now();
  return html.replace(
    pattern,
    (_match, attribute: string, quote: string, url: string, file: string) => {
      const { exp, sig } = signUploadPath(`${organizationId}/${file}`, now);
      return `${attribute}${quote}${url}?exp=${exp}&amp;sig=${sig}${quote}`;
    }
  );
}

// ===========================================
// PUBLIC PAGE ACCESS
// ===========================================

/**
 * Get a public page by its slug
 */
export async function getPublicPage(slug: string): Promise<PublicPage> {
  const page = await prisma.page.findFirst({
    where: {
      publicSlug: slug,
      trashedAt: null,
    },
    select: {
      id: true,
      organizationId: true,
      title: true,
      htmlContent: true,
      isPublic: true,
      publicSlug: true,
      createdAt: true,
      updatedAt: true,
      createdBy: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  if (!page.isPublic) {
    throw new Error('PAGE_NOT_PUBLIC');
  }

  await assertServedWorkspace(page.organizationId);

  const { organizationId, ...publicPage } = page;
  return { ...publicPage, htmlContent: signUploadUrls(page.htmlContent, organizationId) };
}

/**
 * A page of an encrypted workspace is never served without sign-in, also when it
 * was made public or shared before encryption was enabled (D-4). The answer is the
 * one for a missing page, so that it tells nothing about the page.
 * @throws PAGE_NOT_FOUND
 */
async function assertServedWorkspace(organizationId: string): Promise<void> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { isEncrypted: true },
  });
  if (!org || org.isEncrypted) {
    throw new Error('PAGE_NOT_FOUND');
  }
}

/**
 * Toggle public access for a page
 */
export async function togglePublicAccess(
  pageId: string,
  isPublic: boolean
): Promise<{ id: string; isPublic: boolean; publicSlug: string | null }> {
  const page = await prisma.page.findUnique({
    where: { id: pageId },
    select: { id: true, title: true, isPublic: true, publicSlug: true, organizationId: true },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  // Block public sharing for encrypted workspaces — content is E2EE and cannot be viewed publicly
  if (isPublic) {
    const org = await prisma.organization.findUnique({
      where: { id: page.organizationId },
      select: { isEncrypted: true },
    });
    if (org?.isEncrypted) {
      throw new Error('PUBLIC_SHARING_DISABLED_ENCRYPTED');
    }
  }

  // If enabling public access and no slug exists, generate one
  let publicSlug = page.publicSlug;
  if (isPublic && !publicSlug) {
    publicSlug = await generatePublicSlug(page.title);
  }

  const updated = await prisma.page.update({
    where: { id: pageId },
    data: {
      isPublic,
      ...(isPublic && !page.publicSlug ? { publicSlug } : {}),
    },
  });

  return {
    id: updated.id,
    isPublic: updated.isPublic,
    publicSlug: updated.publicSlug,
  };
}

/**
 * Generate a unique URL-safe slug from a title
 */
export async function generatePublicSlug(title: string): Promise<string> {
  // Convert to lowercase and replace non-alphanumeric with hyphens
  const baseSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, ''); // Remove leading/trailing hyphens

  // Try generating a unique slug (with collision detection)
  let attempts = 0;
  const maxAttempts = 5;

  while (attempts < maxAttempts) {
    const randomSuffix = crypto.randomBytes(4).toString('hex');
    const slug = `${baseSlug}-${randomSuffix}`;

    // Check for collisions
    const existing = await prisma.page.findFirst({
      where: { publicSlug: slug },
      select: { id: true },
    });

    if (!existing) {
      return slug;
    }

    attempts++;
  }

  // Fallback: use timestamp + random for guaranteed uniqueness
  return `${baseSlug}-${Date.now().toString(36)}`;
}

// ===========================================
// SHARE TOKEN ACCESS
// ===========================================

/**
 * Get a page by its share token
 */
export async function getPageByShareToken(token: string): Promise<SharedPage> {
  // Find the permission with this share token
  const permission = await prisma.pagePermission.findFirst({
    where: {
      shareToken: token,
    },
    include: {
      page: {
        select: {
          id: true,
          organizationId: true,
          title: true,
          htmlContent: true,
          icon: true,
          trashedAt: true,
          createdAt: true,
          updatedAt: true,
          createdBy: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
    },
  });

  if (!permission) {
    throw new Error('INVALID_SHARE_TOKEN');
  }

  // Check if token is expired
  if (permission.expiresAt && permission.expiresAt < new Date()) {
    throw new Error('SHARE_TOKEN_EXPIRED');
  }

  // Check if page is trashed
  if (!permission.page || permission.page.trashedAt) {
    throw new Error('PAGE_NOT_FOUND');
  }

  await assertServedWorkspace(permission.page.organizationId);

  // Track guest access timestamp (fire-and-forget)
  prisma.pagePermission
    .update({
      where: { id: permission.id },
      data: { lastAccessedAt: new Date() },
    })
    .catch((err) => {
      logger.error(err, '[public] failed to update share token access timestamp');
    });

  return {
    id: permission.page.id,
    title: permission.page.title,
    htmlContent: signUploadUrls(permission.page.htmlContent, permission.page.organizationId),
    icon: permission.page.icon,
    createdAt: permission.page.createdAt,
    updatedAt: permission.page.updatedAt,
    createdBy: permission.page.createdBy,
    permission: {
      level: permission.level,
      expiresAt: permission.expiresAt,
    },
  };
}
