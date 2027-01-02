/**
 * Shared TypeScript types
 */

// ===========================================
// ENUMS & CONSTANTS
// ===========================================

export type OrgRole = 'OWNER' | 'ADMIN' | 'MEMBER';
export type PermissionLevel = 'VIEW' | 'EDIT' | 'FULL_ACCESS';
export type PagePermissionLevel = PermissionLevel; // Alias for clarity
export type StorageType = 'LOCAL' | 'MINIO' | 'S3';
export type NotificationType =
  | 'MENTION'
  | 'COMMENT_REPLY'
  | 'PAGE_SHARED'
  | 'COMMENT_RESOLVED'
  | 'INVITATION'
  | 'TASK_DUE'
  | 'AUTOMATION';

export type PropertyType =
  | 'TEXT'
  | 'NUMBER'
  | 'SELECT'
  | 'MULTI_SELECT'
  | 'DATE'
  | 'CHECKBOX'
  | 'URL'
  | 'EMAIL'
  | 'PHONE'
  | 'PERSON'
  | 'FILES'
  | 'RELATION'
  | 'ROLLUP'
  | 'FORMULA'
  | 'CREATED_TIME'
  | 'CREATED_BY'
  | 'UPDATED_TIME'
  | 'UPDATED_BY'
  | 'DURATION'
  | 'RECURRENCE';

export type RecurrenceStatus = 'ACTIVE' | 'PAUSED' | 'CANCELLED';

export type AutomationTriggerType = 'ROW_CREATED' | 'PROPERTY_UPDATED' | 'DATE_REACHED';
export type AutomationActionType =
  'UPDATE_PROPERTY' | 'SEND_NOTIFICATION' | 'CREATE_PAGE' | 'ASSIGN_USER';
export type AutomationLogStatus = 'SUCCESS' | 'FAILED' | 'SKIPPED';

export type ViewType = 'TABLE' | 'KANBAN' | 'CALENDAR' | 'GALLERY' | 'GANTT';

// ===========================================
// API RESPONSE
// ===========================================

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  meta?: PaginationMeta;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

// ===========================================
// USER & AUTH
// ===========================================

export interface User {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  locale: string;
  isSuperAdmin: boolean;
  emailVerified: boolean;
  onboardingCompletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  userId: string;
  userAgent: string | null;
  ipAddress: string | null;
  lastActiveAt: string;
  expiresAt: string;
  createdAt: string;
}

// OAuth providers
export type OAuthProvider = 'github' | 'google';

export interface LinkedAccount {
  id: string;
  provider: OAuthProvider;
  providerAccountId: string;
  createdAt: string;
}

export interface OAuthProviderConfig {
  provider: OAuthProvider;
  name: string;
  icon: string;
  configured: boolean;
}

// ===========================================
// ORGANIZATION
// ===========================================

export interface Organization {
  id: string;
  name: string;
  slug: string;
  logoUrl: string | null;
  accentColor: string | null;
  allowedDomains: string[];
  aiEnabled: boolean;
  isEncrypted: boolean;
  encryptionDisabledAt: string | null;
  /** Files may be encrypted, also after encryption was turned off: members keep their keys. */
  hasFileKeys: boolean;
  /**
   * How pages sync: 1 as readable Yjs, 2 as sealed entries (utils/sync-entry.ts). A higher
   * value is from a newer server. An old server sends none, which means 1.
   */
  contentFormat?: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationMember {
  id: string;
  organizationId: string;
  userId: string;
  role: OrgRole;
  createdAt: string;
}

export interface OrganizationMembership extends OrganizationMember {
  organization: Organization;
  user?: User;
}

export interface Invitation {
  id: string;
  organizationId: string;
  email: string;
  role: OrgRole;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED';
  expiresAt: string;
  createdAt: string;
}

// ===========================================
// PAGE & CONTENT
// ===========================================

export type PageType = 'document' | 'canvas';

/** Only a SYNCED page syncs through the collaboration server. */
export type PageSyncState = 'LEGACY' | 'SYNCED' | 'NEEDS_CHOICE';

export interface Page {
  id: string;
  organizationId: string;
  parentId: string | null;
  position: number;
  type: PageType;
  title: string;
  icon: string | null;
  coverUrl: string | null;
  htmlContent: string | null;
  /** Counts the saves of htmlContent. A save sends the one it was made from. */
  contentRevision: number;
  /** htmlContent was made from the Yjs state of the page. Absent in lists. */
  htmlFromYjs?: boolean;
  /** Absent in lists and in a copy cached by an older release: treat as LEGACY. */
  syncState?: PageSyncState;
  /** The Yjs history of a SYNCED page; null otherwise. */
  yjsLineage?: string | null;
  /**
   * The number of the workspace key that sealed htmlContent, and of the one that sealed the
   * entries of a page that syncs in format 2. Absent: the first key. They say nothing about
   * content that no browser sealed.
   */
  htmlKeyEpoch?: number;
  yjsKeyEpoch?: number;
  isPublic: boolean;
  publicSlug: string | null;
  trashedAt: string | null;
  createdById: string;
  updatedById: string | null;
  createdAt: string;
  updatedAt: string;
  /** The caller may change the page. Absent in the page tree and other lists. */
  canEdit?: boolean;
}

/** The body of a request to create a page. */
export interface CreatePageRequest {
  title?: string;
  parentId?: string | null;
  icon?: string | null;
  type?: 'document' | 'canvas';
}

/** The body of a request to update a page. */
export interface UpdatePageRequest {
  title?: string;
  icon?: string | null;
  coverUrl?: string | null;
  isPublic?: boolean;
  publicSlug?: string | null;
  htmlContent?: string | null;
  /**
   * With htmlContent: the contentRevision that text was made from. It comes
   * from the caller, never from a cache, which may hold a later one.
   */
  expectedRevision?: number;
  /** The number of the workspace key that sealed htmlContent. None means 1. */
  keyEpoch?: number;
  /** htmlContent was made from the Yjs state: stored only while there is no saved text. */
  fromYjs?: true;
  /**
   * The copy of the body that the editor of a SYNCED page derives from the shared
   * document. It needs the page's yjsLineage and no revision.
   */
  derived?: true;
  yjsLineage?: string;
  /**
   * Where a body write came from. Quick capture says so, because its meaning is "add this
   * to the page": the server keeps that with the incoming copy of a live page.
   */
  source?: 'quick-capture';
}

export interface PageWithChildren extends Page {
  children: PageWithChildren[];
}

export interface PageVersion {
  id: string;
  pageId: string;
  version: number;
  title: string;
  createdById: string;
  createdAt: string;
}

export interface PagePermission {
  id: string;
  pageId: string;
  userId: string | null;
  level: PermissionLevel;
  shareToken: string | null;
  expiresAt: string | null;
  grantedById: string;
  createdAt: string;
  updatedAt: string;
  user?: User;
  grantedBy?: User;
}

export interface Favorite {
  id: string;
  userId: string;
  pageId: string;
  position: number;
  page?: Page;
}

// ===========================================
// COMMENTS & MENTIONS
// ===========================================

export interface Comment {
  id: string;
  pageId: string;
  userId: string;
  blockId: string | null;
  content: string;
  parentId: string | null;
  resolved: boolean;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  user?: User;
  replies?: Comment[];
}

export interface Mention {
  id: string;
  commentId: string;
  userId: string;
  createdAt: string;
}

// ===========================================
// DATABASE (Tables)
// ===========================================

export interface Database {
  id: string;
  organizationId: string;
  pageId: string | null;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface DatabaseProperty {
  id: string;
  databaseId: string;
  name: string;
  type: PropertyType;
  position: number;
  config: Record<string, unknown> | null;
}

export interface DatabaseView {
  id: string;
  databaseId: string;
  name: string;
  type: ViewType;
  position: number;
  config: Record<string, unknown> | null;
}

export interface DatabaseRow {
  id: string;
  databaseId: string;
  position: number;
  cells: Record<string, unknown>;
  /** Goes up by one each time the cells change on the server. */
  version: number;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  recurrenceRule: string | null;
  recurrenceStatus: RecurrenceStatus | null;
  nextOccurrenceAt: string | null;
  recurrenceParentId: string | null;
}

/** A cell value that an offline edit overwrote on the server (rule D2). */
export interface RowCellConflict {
  propertyId: string;
  /** The server value before the edit replaced it. */
  overwritten: unknown;
}

export interface DatabaseWithRelations extends Database {
  properties: DatabaseProperty[];
  views: DatabaseView[];
  rows: DatabaseRow[];
}

// ===========================================
// AUTOMATIONS
// ===========================================

export interface Automation {
  id: string;
  organizationId: string;
  databaseId: string;
  name: string;
  isEnabled: boolean;
  triggerType: AutomationTriggerType;
  triggerConfig: Record<string, unknown> | null;
  actionType: AutomationActionType;
  actionConfig: Record<string, unknown> | null;
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationLog {
  id: string;
  automationId: string;
  triggerRowId: string | null;
  status: AutomationLogStatus;
  errorMessage: string | null;
  durationMs: number | null;
  createdAt: string;
}

// ===========================================
// FILES & STORAGE
// ===========================================

export interface FileInfo {
  id: string;
  organizationId: string;
  pageId: string | null;
  name: string;
  originalName: string;
  mimeType: string;
  size: number;
  storageType: StorageType;
  storagePath: string;
  url: string | null;
  /** The browser encrypted the content: `size` is that of the encrypted bytes. */
  encrypted: boolean;
  /** The number of the workspace key that sealed the content. Absent: the first key. */
  keyEpoch?: number;
  uploadedById: string;
  createdAt: string;
}

/** The upload limits of this server. */
export interface FileLimits {
  /** The largest file in bytes, before encryption. */
  maxFileSize: number;
}

export interface FilesCellItem {
  id: string;
  name: string;
  url: string;
  mimeType: string;
  size: number;
}

export interface StorageInfo {
  type: StorageType;
  totalFiles: number;
  totalSize: number;
}

export interface StorageConnectionResult {
  success: boolean;
  message: string;
}

// ===========================================
// NOTIFICATIONS
// ===========================================

export interface NotificationData {
  pageId?: string;
  pageTitle?: string;
  commentId?: string;
  organizationId?: string;
  organizationName?: string;
  actorId?: string;
  actorName?: string;
  [key: string]: unknown;
}

export interface Notification {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  message: string | null;
  data: NotificationData | null;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
}

// ===========================================
// SEARCH
// ===========================================

export interface SearchResult {
  id: string;
  title: string;
  titleHighlight: string;
  contentHighlight: string;
  icon: string | null;
  createdById: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  rank: number;
}

export interface SearchFilters {
  q: string;
  limit?: number;
  offset?: number;
  dateFrom?: string;
  dateTo?: string;
  createdById?: string;
}

export interface SearchResponse {
  results: SearchResult[];
  total: number;
  query: string;
}

// ===========================================
// WEBHOOKS & API
// ===========================================

export type WebhookEvent =
  | 'page.created'
  | 'page.updated'
  | 'page.deleted'
  | 'database.created'
  | 'database.updated'
  | 'database.deleted'
  | 'comment.created'
  | 'comment.resolved'
  | 'member.added'
  | 'member.removed'
  | 'backup.completed';

export type WebhookDeliveryStatus = 'PENDING' | 'SUCCESS' | 'FAILED';

export interface Webhook {
  id: string;
  organizationId: string;
  name: string;
  url: string;
  secret: string; // Masked when returned from API (e.g. "whsec_****abcd")
  events: string[];
  isActive: boolean;
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  event: string;
  payload: Record<string, unknown>;
  status: WebhookDeliveryStatus;
  statusCode: number | null;
  responseBody: string | null;
  attempts: number;
  nextRetryAt: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ApiToken {
  id: string;
  userId: string;
  name: string;
  tokenPrefix: string; // First 8 chars for display
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface ApiTokenCreateResponse extends ApiToken {
  rawToken: string; // Full token, shown only once
}

// ===========================================
// TEMPLATES
// ===========================================

export type TemplateCategory = 'Meeting' | 'Project' | 'Personal' | 'Team' | 'Other';

export interface Template {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  icon: string | null;
  category: string | null;
  isBuiltIn: boolean;
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

// ===========================================
// AUDIT & ADMIN
// ===========================================

export interface AuditLog {
  id: string;
  organizationId: string | null;
  userId: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: string;
  user?: User;
}

// ===========================================
// DEVELOPER INFO
// ===========================================

export interface DeveloperInfo {
  name: string;
  website: string;
}

export const DEVELOPER_INFO: DeveloperInfo = {
  name: 'Akaal Creatives',
  website: 'https://www.akaalcreatives.com',
};

// ===========================================
// BACKUPS
// ===========================================

export type BackupType = 'ORGANISATION' | 'SYSTEM';
export type BackupStatus = 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
export type BackupStorageType = 'LOCAL' | 'S3';

export interface Backup {
  id: string;
  type: BackupType;
  status: BackupStatus;
  organizationId: string | null;
  fileName: string | null;
  fileSize: number | null;
  storagePath: string | null;
  storageType: string | null;
  isEncrypted: boolean;
  errorMessage: string | null;
  triggeredById: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface BackupSettings {
  enabled: boolean;
  storageType: BackupStorageType;
  schedule: string;
  retentionDays: number;
  maxSizeMb: number;
  pgDumpAvailable: boolean;
}
