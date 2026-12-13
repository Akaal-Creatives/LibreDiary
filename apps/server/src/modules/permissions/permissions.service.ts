import { prisma } from '../../lib/prisma.js';
import type { PagePermission, PermissionLevel } from '../../generated/prisma/client.js';
import crypto from 'crypto';
import { createPageSharedNotification } from '../notifications/notifications.service.js';
import { logAudit } from '../audit/audit.service.js';
import { logger } from '../../lib/logger.js';
import { requestAccessRecheck } from '../collaboration/live-notifier.js';

// ===========================================
// TYPES
// ===========================================

export interface PageAccessResult {
  hasAccess: boolean;
  level: PermissionLevel | null;
  reason?: string;
}

export interface PagePermissionWithUser extends PagePermission {
  user?: {
    id: string;
    email: string;
    name: string | null;
  } | null;
  grantedBy?: {
    id: string;
    email: string;
    name: string | null;
  };
}

// Permission level hierarchy (higher index = more permissions)
const PERMISSION_HIERARCHY: PermissionLevel[] = ['VIEW', 'EDIT', 'FULL_ACCESS'];

/**
 * Check if a permission level meets the required level
 */
function meetsRequiredLevel(actualLevel: PermissionLevel, requiredLevel: PermissionLevel): boolean {
  const actualIndex = PERMISSION_HIERARCHY.indexOf(actualLevel);
  const requiredIndex = PERMISSION_HIERARCHY.indexOf(requiredLevel);
  return actualIndex >= requiredIndex;
}

/**
 * Generate a secure share token
 */
function generateShareToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

// ===========================================
// ACCESS CHECK
// ===========================================

/**
 * Check if a user has the required permission level for a page
 */
export async function checkPageAccess(
  userId: string,
  pageId: string,
  requiredLevel: PermissionLevel
): Promise<PageAccessResult> {
  // Get the page with organization info
  const page = await prisma.page.findFirst({
    where: { id: pageId },
    select: {
      id: true,
      organizationId: true,
      createdById: true,
      isPublic: true,
      trashedAt: true,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  // Page creator always has full access
  if (page.createdById === userId) {
    return {
      hasAccess: meetsRequiredLevel('FULL_ACCESS', requiredLevel),
      level: 'FULL_ACCESS',
    };
  }

  // Check explicit permission and org membership in parallel
  const [explicitPermission, membership] = await Promise.all([
    prisma.pagePermission.findFirst({
      where: {
        pageId,
        userId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    }),
    prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId: page.organizationId,
          userId,
        },
      },
    }),
  ]);

  if (explicitPermission) {
    return {
      hasAccess: meetsRequiredLevel(explicitPermission.level, requiredLevel),
      level: explicitPermission.level,
    };
  }

  if (membership) {
    // Org members get VIEW access by default
    // Owners and Admins could get higher access - customize as needed
    const inheritedLevel: PermissionLevel = 'VIEW';
    return {
      hasAccess: meetsRequiredLevel(inheritedLevel, requiredLevel),
      level: inheritedLevel,
    };
  }

  // No access
  return {
    hasAccess: false,
    level: null,
    reason: 'User is not a member of the organization and has no explicit permission',
  };
}

// ===========================================
// CAN EDIT
// ===========================================

/**
 * The one "can edit" rule, for REST now and for the live sync later: a member
 * may change a page unless an unexpired VIEW grant names them, and the page
 * creator always may. True only when this holds for every page in the list.
 *
 * checkPageAccess is not used: it gives every member without a grant VIEW,
 * which would stop teammates editing together.
 */
async function mayChangePages(orgId: string, pageIds: string[], userId: string): Promise<boolean> {
  const [membership, viewGrant] = await Promise.all([
    prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId } },
    }),
    prisma.pagePermission.findFirst({
      where: {
        pageId: { in: pageIds },
        userId,
        level: 'VIEW',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        page: { createdById: { not: userId } },
      },
      select: { id: true },
    }),
  ]);
  return Boolean(membership) && !viewGrant;
}

/** False for a user who is not a member and for a missing or trashed page. */
export async function canEditPage(pageId: string, userId: string): Promise<boolean> {
  const page = await prisma.page.findFirst({
    where: { id: pageId },
    select: { organizationId: true, trashedAt: true },
  });
  if (!page || page.trashedAt) {
    return false;
  }
  return mayChangePages(page.organizationId, [pageId], userId);
}

/**
 * Throw PAGE_READ_ONLY unless the user may change every page. The caller
 * decides about the bin: restore and permanent delete act on trashed pages.
 */
export async function assertCanChange(
  orgId: string,
  pageIds: string[],
  userId: string
): Promise<void> {
  if (!(await mayChangePages(orgId, pageIds, userId))) {
    throw new Error('PAGE_READ_ONLY');
  }
}

/** A page response with the caller's right to edit it. */
export async function withCanEdit<T extends { id: string }>(
  page: T,
  userId: string
): Promise<T & { canEdit: boolean }> {
  return { ...page, canEdit: await canEditPage(page.id, userId) };
}

/**
 * Guard for changes to the grants and share links of a page. Without it a
 * view-only member could raise or remove their own grant. A grant id must
 * belong to the page in the URL.
 */
export async function assertCanManagePermissions(
  orgId: string,
  pageId: string,
  userId: string,
  permissionId?: string
): Promise<void> {
  const page = await prisma.page.findFirst({
    where: { id: pageId, organizationId: orgId },
    select: { id: true },
  });
  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }
  await assertCanChange(orgId, [pageId], userId);
  if (permissionId === undefined) {
    return;
  }
  const grant = await prisma.pagePermission.findFirst({
    where: { id: permissionId, pageId },
    select: { id: true },
  });
  if (!grant) {
    throw new Error('PERMISSION_NOT_FOUND');
  }
}

// ===========================================
// PERMISSION MANAGEMENT
// ===========================================

/**
 * Grant permission to a user for a page
 */
export async function grantPermission(
  pageId: string,
  userId: string,
  level: PermissionLevel,
  grantedById: string
): Promise<PagePermissionWithUser> {
  // Verify page exists and get title for notification
  const page = await prisma.page.findFirst({
    where: { id: pageId },
    select: {
      id: true,
      title: true,
    },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  // Check if permission already exists
  const existing = await prisma.pagePermission.findFirst({
    where: {
      pageId,
      userId,
    },
  });

  if (existing) {
    throw new Error('PERMISSION_EXISTS');
  }

  const permission = await prisma.pagePermission.create({
    data: {
      pageId,
      userId,
      level,
      grantedById,
    },
    include: { user: true },
  });

  // Send notification to the user who was granted access (unless granting to self)
  if (userId !== grantedById) {
    try {
      const grantor = await prisma.user.findUnique({
        where: { id: grantedById },
        select: { name: true },
      });
      const actorName = grantor?.name || 'Someone';

      await createPageSharedNotification({
        recipientId: userId,
        actorId: grantedById,
        actorName,
        pageId,
        pageTitle: page.title,
        permissionLevel: level,
      });
    } catch (error) {
      // Log but don't fail permission grant if notification fails
      logger.error(error, 'failed to create page shared notification');
    }
  }

  requestAccessRecheck(pageId);

  logAudit({
    action: 'PERMISSION_GRANTED',
    userId: grantedById,
    resourceType: 'page',
    resourceId: pageId,
    metadata: { targetUserId: userId, level },
  });

  return permission;
}

/**
 * Revoke a permission
 */
export async function revokePermission(permissionId: string): Promise<void> {
  const permission = await prisma.pagePermission.findUnique({
    where: { id: permissionId },
  });

  if (!permission) {
    throw new Error('PERMISSION_NOT_FOUND');
  }

  await prisma.pagePermission.delete({
    where: { id: permissionId },
  });

  // An open connection of that member must lose what the permission gave
  requestAccessRecheck(permission.pageId);

  logAudit({
    action: 'PERMISSION_REVOKED',
    resourceType: 'permission',
    resourceId: permissionId,
    metadata: { pageId: permission.pageId, userId: permission.userId },
  });
}

/**
 * List all permissions for a page
 */
export async function listPagePermissions(pageId: string): Promise<PagePermissionWithUser[]> {
  return prisma.pagePermission.findMany({
    where: { pageId },
    include: { user: true, grantedBy: true },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Update permission level
 */
export async function updatePermissionLevel(
  permissionId: string,
  level: PermissionLevel
): Promise<PagePermissionWithUser> {
  const permission = await prisma.pagePermission.findUnique({
    where: { id: permissionId },
  });

  if (!permission) {
    throw new Error('PERMISSION_NOT_FOUND');
  }

  const updated = await prisma.pagePermission.update({
    where: { id: permissionId },
    data: { level },
    include: { user: true },
  });

  requestAccessRecheck(permission.pageId);

  logAudit({
    action: 'PERMISSION_UPDATED',
    resourceType: 'permission',
    resourceId: permissionId,
    metadata: { pageId: permission.pageId, level },
  });

  return updated;
}

// ===========================================
// SHARE LINKS
// ===========================================

/**
 * Create a shareable link for a page
 */
export async function createShareLink(
  pageId: string,
  level: PermissionLevel,
  grantedById: string,
  expiresAt?: Date
): Promise<PagePermission> {
  // Verify page exists
  const page = await prisma.page.findFirst({
    where: { id: pageId },
  });

  if (!page) {
    throw new Error('PAGE_NOT_FOUND');
  }

  // A share link serves page content without sign-in: never in an encrypted workspace (D-4)
  const org = await prisma.organization.findUnique({
    where: { id: page.organizationId },
    select: { isEncrypted: true },
  });
  if (!org) {
    throw new Error(`createShareLink: organisation of page ${pageId} not found`);
  }
  if (org.isEncrypted) {
    throw new Error('SHARE_LINKS_DISABLED_ENCRYPTED');
  }

  const shareToken = generateShareToken();

  const shareLink = await prisma.pagePermission.create({
    data: {
      pageId,
      userId: null, // No specific user - anyone with the token
      level,
      shareToken,
      expiresAt: expiresAt ?? null,
      grantedById,
    },
  });

  logAudit({
    action: 'SHARE_LINK_CREATED',
    userId: grantedById,
    resourceType: 'page',
    resourceId: pageId,
    metadata: { level },
  });

  return shareLink;
}

/**
 * Validate a share token and return the permission if valid
 */
export async function validateShareToken(token: string): Promise<PagePermission | null> {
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
          trashedAt: true,
        },
      },
    },
  });

  if (!permission) {
    return null;
  }

  // Check expiration
  if (permission.expiresAt && permission.expiresAt < new Date()) {
    return null;
  }

  // Check if page is trashed
  if (permission.page?.trashedAt) {
    return null;
  }

  return permission;
}

/**
 * Delete a share link
 */
export async function deleteShareLink(permissionId: string): Promise<void> {
  const permission = await prisma.pagePermission.findUnique({
    where: { id: permissionId },
  });

  if (!permission || !permission.shareToken) {
    throw new Error('SHARE_LINK_NOT_FOUND');
  }

  await prisma.pagePermission.delete({
    where: { id: permissionId },
  });

  logAudit({
    action: 'SHARE_LINK_DELETED',
    resourceType: 'page',
    resourceId: permission.pageId,
  });
}

/**
 * List all share links for a page
 */
export async function listShareLinks(pageId: string): Promise<PagePermission[]> {
  return prisma.pagePermission.findMany({
    where: {
      pageId,
      shareToken: { not: null },
    },
    orderBy: { createdAt: 'desc' },
  });
}
