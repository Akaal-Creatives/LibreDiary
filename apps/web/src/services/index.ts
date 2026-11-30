export { api, ApiError } from './api';
export { authService } from './auth.service';
export type {
  AuthResponse,
  OrgMembership,
  LoginInput,
  RegisterInput,
  SessionInfo,
  InviteInfo,
} from './auth.service';
export { organizationsService } from './organizations.service';
export type {
  CreateOrganizationInput,
  UpdateOrganizationInput,
  MemberWithUser,
  InviteInfo as OrgInviteInfo,
  CreateInviteInput,
  OrganizationWithMembership,
} from './organizations.service';
export { pagesService } from './pages.service';
export type {
  CreatePageInput,
  UpdatePageInput,
  MovePageInput,
  FavoriteWithPage,
} from './pages.service';
export { setupService } from './setup.service';
export type { SetupStatus, SetupInput, SetupResult } from './setup.service';
export * as oauthService from './oauth.service';
export * as adminService from './admin.service';
export type {
  AdminStats,
  AdminUser,
  AdminUserDetail,
  AdminOrganization,
  AdminOrgDetail,
  AuditLogEntry,
  AuditLogFilters,
  Pagination,
} from './admin.service';
export { versionsService } from './versions.service';
export type { PageVersion } from './versions.service';
export { commentsService } from './comments.service';
export type {
  Comment,
  CommentAuthor,
  CreateCommentInput,
  UpdateCommentInput,
} from './comments.service';
export { mentionsService } from './mentions.service';
export type { Mention, MentionUser } from './mentions.service';
export { notificationsService } from './notifications.service';
export type {
  NotificationResponse,
  UnreadCountResponse,
  GetNotificationsOptions,
} from './notifications.service';
export {
  searchService,
  getRecentSearches,
  saveRecentSearch,
  removeRecentSearch,
  clearRecentSearches,
} from './search.service';
export type { SearchServiceResponse } from './search.service';
export { databasesService } from './databases.service';
export { templatesService } from './templates.service';
export { filesService } from './files.service';
export { backupsService } from './backups.service';
export type { CreateBackupInput } from './backups.service';
export { apiTokensService } from './api-tokens.service';
export { webhooksService } from './webhooks.service';
export { gdprService } from './gdpr.service';
export { encryptionService } from './encryption.service';
export type {
  EncryptionSetupInput,
  EncryptionStatus,
  EncryptionData,
  RecoveryUpdateInput,
  EnableWorkspaceInput,
  WorkspaceKeyShare,
  ShareKeyInput,
} from './encryption.service';
export type { DataExport, DeletionStatus } from './gdpr.service';
export type {
  CreateTemplateInput,
  CreateTemplateFromPageInput,
  UpdateTemplateInput,
  GetTemplatesOptions,
  UseTemplateInput,
} from './templates.service';
export type {
  CreateDatabaseInput as CreateDatabaseServiceInput,
  UpdateDatabaseInput as UpdateDatabaseServiceInput,
  CreatePropertyInput as CreatePropertyServiceInput,
  UpdatePropertyInput as UpdatePropertyServiceInput,
  CreateRowInput as CreateRowServiceInput,
  UpdateRowInput as UpdateRowServiceInput,
  CreateViewInput as CreateViewServiceInput,
  UpdateViewInput as UpdateViewServiceInput,
} from '@librediary/shared';
export type {
  SetRecurrenceInput as SetRecurrenceServiceInput,
  SetRecurrenceStatusInput as SetRecurrenceStatusServiceInput,
  CreateAutomationInput as CreateAutomationServiceInput,
  UpdateAutomationInput as UpdateAutomationServiceInput,
} from './databases.service';
