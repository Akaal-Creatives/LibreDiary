/**
 * Zod validation schemas shared between frontend and backend
 */

import { z } from 'zod';
import { CHART_AGGREGATIONS, CHART_TYPES } from '../utils/chart.js';

// ===========================================
// COMMON SCHEMAS
// ===========================================

export const emailSchema = z.string().email('Invalid email address').toLowerCase().trim();

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters');

export const slugSchema = z
  .string()
  .min(3, 'Slug must be at least 3 characters')
  .max(50, 'Slug must be at most 50 characters')
  .regex(/^[a-z0-9-]+$/, 'Slug can only contain lowercase letters, numbers, and hyphens');

export const cuidSchema = z.string().cuid();

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ===========================================
// AUTH SCHEMAS
// ===========================================

export const loginSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
});

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().min(1, 'Name is required').max(100).trim(),
  inviteToken: z.string().min(1, 'Invite token is required'),
});

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Token is required'),
  password: passwordSchema,
});

export const verifyEmailSchema = z.object({
  token: z.string().min(1, 'Token is required'),
});

// ===========================================
// ORGANIZATION SCHEMAS
// ===========================================

export const createOrganizationSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100).trim(),
  slug: slugSchema,
  allowedDomains: z.array(z.string()).optional(),
});

export const updateOrganizationSchema = z.object({
  name: z.string().min(1).max(100).trim().optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'Invalid color format')
    .optional(),
  allowedDomains: z.array(z.string()).optional(),
  aiEnabled: z.boolean().optional(),
});

export const inviteUserSchema = z.object({
  email: emailSchema,
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER']).default('MEMBER'),
});

export const updateMemberRoleSchema = z.object({
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER']),
});

// ===========================================
// PAGE SCHEMAS
// ===========================================

export const createPageSchema = z.object({
  title: z.string().max(500).optional(),
  parentId: cuidSchema.nullable().optional(),
  icon: z.string().max(50).optional(),
});

export const updatePageSchema = z.object({
  title: z.string().max(500).optional(),
  parentId: cuidSchema.nullable().optional(),
  icon: z.string().max(50).nullable().optional(),
  coverUrl: z.string().url().nullable().optional(),
  position: z.number().int().min(0).optional(),
});

export const movePageSchema = z.object({
  parentId: cuidSchema.nullable().optional(),
  position: z.number().int().min(0).optional(),
});

export const sharePageSchema = z.object({
  isPublic: z.boolean().optional(),
});

export const updatePagePermissionSchema = z.object({
  userId: cuidSchema.optional(),
  email: emailSchema.optional(),
  level: z.enum(['VIEW', 'EDIT', 'FULL_ACCESS']),
});

export const guestAccessSchema = z.object({
  email: emailSchema,
  name: z.string().max(100).optional(),
  level: z.enum(['VIEW', 'EDIT']).default('VIEW'),
  expiresAt: z.string().datetime().optional(),
});

// ===========================================
// COMMENT SCHEMAS
// ===========================================

export const createCommentSchema = z.object({
  content: z.string().min(1, 'Comment cannot be empty').max(10000),
  blockId: z.string().optional(),
  parentId: cuidSchema.optional(),
  mentions: z.array(cuidSchema).optional(),
});

export const updateCommentSchema = z.object({
  content: z.string().min(1).max(10000).optional(),
  resolved: z.boolean().optional(),
});

// ===========================================
// DATABASE SCHEMAS
// ===========================================

export const createDatabaseSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200).trim(),
  pageId: cuidSchema.optional(),
});

export const propertyTypeSchema = z.enum([
  'TEXT',
  'NUMBER',
  'SELECT',
  'MULTI_SELECT',
  'DATE',
  'CHECKBOX',
  'URL',
  'EMAIL',
  'PHONE',
  'PERSON',
  'FILES',
  'RELATION',
  'ROLLUP',
  'FORMULA',
  'CREATED_TIME',
  'CREATED_BY',
  'UPDATED_TIME',
  'UPDATED_BY',
  'DURATION',
  'RECURRENCE',
]);

// ===========================================
// PROPERTY CONFIG SCHEMAS (per-type validation)
// ===========================================

const selectOptionSchema = z.object({
  label: z.string().min(1).max(100),
  colour: z.string().max(30).optional(),
});

export const selectConfigSchema = z.object({
  options: z.array(selectOptionSchema).max(200),
});

export const numberConfigSchema = z.object({
  format: z.enum(['number', 'percent', 'currency']).optional(),
});

export const durationConfigSchema = z.object({
  precision: z.enum(['seconds', 'minutes', 'hours']).optional(),
  format: z.enum(['hms', 'decimal']).optional(),
});

export const filesConfigSchema = z.object({
  allowedMimeTypes: z.array(z.string().max(100)).max(50).optional(),
});

export const relationConfigSchema = z.object({
  targetDatabaseId: z.string().min(1),
});

export const rollupConfigSchema = z.object({
  relationPropertyId: z.string().min(1),
  targetPropertyId: z.string().min(1),
  aggregation: z.enum(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']),
});

export const formulaConfigSchema = z.object({
  expression: z.string().max(5000),
});

export const recurrenceConfigSchema = z.object({
  // Default RRULE applied to new rows using this property; individual rows can override via recurrenceRule
  defaultRule: z.string().max(500).optional(),
  // Repeat on completion: when this CHECKBOX or SELECT property reaches its done value,
  // the next row is created. Without it, rows repeat on a timer.
  completionPropertyId: z.string().min(1).optional(),
  // Done option label, for a SELECT completion property
  completionValue: z.string().min(1).max(100).optional(),
});

/** Map of property types to their config schemas. Types not listed accept no config. */
const propertyConfigSchemas: Partial<Record<z.infer<typeof propertyTypeSchema>, z.ZodType>> = {
  SELECT: selectConfigSchema,
  MULTI_SELECT: selectConfigSchema,
  NUMBER: numberConfigSchema,
  DURATION: durationConfigSchema,
  FILES: filesConfigSchema,
  RELATION: relationConfigSchema,
  ROLLUP: rollupConfigSchema,
  FORMULA: formulaConfigSchema,
  RECURRENCE: recurrenceConfigSchema,
};

/**
 * Validate property config against its type-specific schema.
 * Returns the validated config, or null if the type has no config schema.
 * Throws ZodError if config is invalid.
 */
export function validatePropertyConfig(
  type: z.infer<typeof propertyTypeSchema>,
  config: unknown
): Record<string, unknown> | null {
  const schema = propertyConfigSchemas[type];
  if (!schema) return null;
  if (config == null) return null;
  return schema.parse(config) as Record<string, unknown>;
}

export const createPropertySchema = z.object({
  name: z.string().min(1).max(100).trim(),
  type: propertyTypeSchema,
  config: z.record(z.string(), z.unknown()).optional(),
});

export const viewTypeSchema = z.enum(['TABLE', 'KANBAN', 'CALENDAR', 'GALLERY', 'GANTT']);

export const ganttZoomSchema = z.enum(['day', 'week', 'month', 'quarter']);

/**
 * Gantt view settings, read from a view's config. Each value names a property of
 * the database. The view checks that each one still exists and has the right type.
 * Filters and sorts share the same config object, so read it with this schema
 * and write it back over the original config.
 */
export const ganttViewConfigSchema = z.object({
  // DATE: the first day of a task
  startProperty: z.string().min(1).optional(),
  // DATE: the last day of a task. Used when set, else durationProperty
  endProperty: z.string().min(1).optional(),
  // NUMBER: the length of a task in days. 0 makes a milestone
  durationProperty: z.string().min(1).optional(),
  // RELATION to this database: the tasks that must end before this one starts
  dependencyProperty: z.string().min(1).optional(),
  // NUMBER from 0 to 100
  progressProperty: z.string().min(1).optional(),
  // SELECT: bar colour from the option colour
  colourProperty: z.string().min(1).optional(),
  // SELECT or PERSON: one group of rows per value
  groupProperty: z.string().min(1).optional(),
  zoom: ganttZoomSchema.optional(),
  showCriticalPath: z.boolean().optional(),
});

export const createViewSchema = z.object({
  name: z.string().min(1).max(100).trim(),
  type: viewTypeSchema,
  config: z.record(z.string(), z.unknown()).optional(),
});

export const updateDatabaseSchema = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  pageId: cuidSchema.nullable().optional(),
});

export const updatePropertySchema = z.object({
  name: z.string().min(1).max(100).trim().optional(),
  type: propertyTypeSchema.optional(),
  config: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const updateViewSchema = z.object({
  name: z.string().min(1).max(100).trim().optional(),
  type: viewTypeSchema.optional(),
  config: z.record(z.string(), z.unknown()).nullable().optional(),
});

/** A row id made by the client, so an offline create can be retried safely. */
export const CLIENT_ROW_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const createRowSchema = z.object({
  id: z.string().regex(CLIENT_ROW_ID_PATTERN).optional(),
  cells: z.record(z.string(), z.unknown()).optional(),
});

export const updateRowSchema = z
  .object({
    cells: z.record(z.string(), z.unknown()).optional(),
    /**
     * Offline edits: the row version and the cell values the client started
     * from. A cell whose server value moved away from its base value since
     * then is a conflict: the new value still wins, and the response returns
     * the overwritten value.
     */
    baseVersion: z.number().int().min(0).optional(),
    baseCells: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => (v.baseVersion === undefined) === (v.baseCells === undefined), {
    message: 'Send baseVersion and baseCells together',
  })
  .refine((v) => !v.baseCells || Object.keys(v.baseCells).every((k) => k in (v.cells ?? {})), {
    message: 'Each baseCells key must also be in cells',
  });

/** Most rows one bulk update may change. */
export const BULK_ROW_UPDATE_MAX = 200;

export const bulkUpdateRowsSchema = z.object({
  rows: z
    .array(
      z.object({
        rowId: z.string().min(1).max(100),
        cells: z.record(z.string(), z.unknown()),
      })
    )
    .min(1)
    .max(BULK_ROW_UPDATE_MAX)
    .refine((rows) => new Set(rows.map((r) => r.rowId)).size === rows.length, {
      message: 'Each rowId may appear only once',
    }),
});

export const reorderSchema = z.object({
  orderedIds: z.array(z.string().min(1)).min(1),
});

// ===========================================
// AUTOMATION SCHEMAS
// ===========================================

export const automationTriggerTypeSchema = z.enum([
  'ROW_CREATED',
  'PROPERTY_UPDATED',
  'DATE_REACHED',
]);

export const automationActionTypeSchema = z.enum([
  'UPDATE_PROPERTY',
  'SEND_NOTIFICATION',
  'CREATE_PAGE',
  'ASSIGN_USER',
]);

export const triggerConfigSchema = z.object({
  propertyId: z.string().optional(),
  matchValue: z.string().max(500).optional(),
  daysBeforeDate: z.number().int().min(0).max(365).optional(),
});

export const actionConfigSchema = z.object({
  propertyId: z.string().optional(),
  value: z.unknown().optional(),
  message: z.string().max(1000).optional(),
  pageTitle: z.string().max(200).optional(),
  // ASSIGN_USER: the member to put in the PERSON property given by propertyId
  userId: z.string().min(1).optional(),
});

export const createAutomationSchema = z.object({
  name: z.string().min(1).max(200).trim(),
  triggerType: automationTriggerTypeSchema,
  triggerConfig: triggerConfigSchema.optional(),
  actionType: automationActionTypeSchema,
  actionConfig: actionConfigSchema.optional(),
});

export const updateAutomationSchema = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  isEnabled: z.boolean().optional(),
  triggerType: automationTriggerTypeSchema.optional(),
  triggerConfig: triggerConfigSchema.nullable().optional(),
  actionType: automationActionTypeSchema.optional(),
  actionConfig: actionConfigSchema.nullable().optional(),
});

// ===========================================
// TEMPLATE SCHEMAS
// ===========================================

export const createTemplateSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200).trim(),
  description: z.string().max(1000).optional(),
  icon: z.string().max(50).optional(),
  category: z.string().max(50).optional(),
});

export const updateTemplateSchema = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(1000).nullable().optional(),
  icon: z.string().max(50).nullable().optional(),
  category: z.string().max(50).nullable().optional(),
});

export const createTemplateFromPageSchema = z.object({
  pageId: z.string().min(1, 'Page ID is required'),
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(1000).optional(),
  icon: z.string().max(50).optional(),
  category: z.string().max(50).optional(),
});

// ===========================================
// FILE SCHEMAS
// ===========================================

export const fileUploadSchema = z.object({
  name: z.string().min(1, 'File name is required').max(255),
  pageId: cuidSchema.optional(),
});

export const fileListQuerySchema = z.object({
  pageId: cuidSchema.optional(),
});

// ===========================================
// API TOKEN SCHEMAS
// ===========================================

export const createApiTokenSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100).trim(),
  expiresAt: z.string().datetime().optional(),
});

// ===========================================
// WEBHOOK SCHEMAS
// ===========================================

export const webhookEventSchema = z.enum([
  'page.created',
  'page.updated',
  'page.deleted',
  'database.created',
  'database.updated',
  'database.deleted',
  'comment.created',
  'comment.resolved',
  'member.added',
  'member.removed',
  'backup.completed',
]);

export const createWebhookSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100).trim(),
  url: z.string().url('Invalid URL'),
  events: z.array(webhookEventSchema).min(1, 'At least one event is required'),
});

export const updateWebhookSchema = z.object({
  name: z.string().min(1).max(100).trim().optional(),
  url: z.string().url().optional(),
  events: z.array(webhookEventSchema).optional(),
  isActive: z.boolean().optional(),
});

// ===========================================
// SEARCH SCHEMAS
// ===========================================

export const searchSchema = z.object({
  q: z.string().min(1, 'Search query is required').max(200),
  type: z.enum(['all', 'pages', 'databases', 'comments']).optional(),
  ...paginationSchema.shape,
});

// ===========================================
// AI SCHEMAS
// ===========================================

export const translateSchema = z.object({
  content: z.string().min(1).max(50000),
  targetLanguage: z.string().min(2).max(10),
  sourceLanguage: z.string().min(2).max(10).optional(),
});

// ===========================================
// BACKUP SCHEMAS
// ===========================================

export const createOrgBackupSchema = z
  .object({
    encrypt: z.boolean().default(false),
    password: z.string().min(8, 'Password must be at least 8 characters').optional(),
  })
  .refine((data) => !data.encrypt || (data.encrypt && data.password), {
    message: 'Password is required when encryption is enabled',
    path: ['password'],
  });

export const createSystemBackupSchema = z
  .object({
    encrypt: z.boolean().default(false),
    password: z.string().min(8, 'Password must be at least 8 characters').optional(),
  })
  .refine((data) => !data.encrypt || (data.encrypt && data.password), {
    message: 'Password is required when encryption is enabled',
    path: ['password'],
  });

export const restoreOrgBackupSchema = z.object({
  password: z.string().optional(),
});

// ===========================================
// TYPE EXPORTS
// ===========================================

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;
export type UpdateOrganizationInput = z.infer<typeof updateOrganizationSchema>;
export type InviteUserInput = z.infer<typeof inviteUserSchema>;
export type CreatePageInput = z.infer<typeof createPageSchema>;
export type UpdatePageInput = z.infer<typeof updatePageSchema>;
export type MovePageInput = z.infer<typeof movePageSchema>;
export type SharePageInput = z.infer<typeof sharePageSchema>;
export type CreateCommentInput = z.infer<typeof createCommentSchema>;
export type UpdateCommentInput = z.infer<typeof updateCommentSchema>;
export type CreateDatabaseInput = z.infer<typeof createDatabaseSchema>;
export type UpdateDatabaseInput = z.infer<typeof updateDatabaseSchema>;
export type CreatePropertyInput = z.infer<typeof createPropertySchema>;
export type UpdatePropertyInput = z.infer<typeof updatePropertySchema>;
export type CreateViewInput = z.infer<typeof createViewSchema>;
export type UpdateViewInput = z.infer<typeof updateViewSchema>;
export type CreateRowInput = z.infer<typeof createRowSchema>;
export type UpdateRowInput = z.infer<typeof updateRowSchema>;
export type BulkUpdateRowsInput = z.infer<typeof bulkUpdateRowsSchema>;
export type ReorderInput = z.infer<typeof reorderSchema>;
export type CreateTemplateInput = z.infer<typeof createTemplateSchema>;
export type UpdateTemplateInput = z.infer<typeof updateTemplateSchema>;
export type CreateTemplateFromPageInput = z.infer<typeof createTemplateFromPageSchema>;
export type CreateApiTokenInput = z.infer<typeof createApiTokenSchema>;
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;
export type UpdateWebhookInput = z.infer<typeof updateWebhookSchema>;
export type SearchInput = z.infer<typeof searchSchema>;
export type TranslateInput = z.infer<typeof translateSchema>;
export type PaginationInput = z.infer<typeof paginationSchema>;
export type FileUploadInput = z.infer<typeof fileUploadSchema>;
export type FileListQueryInput = z.infer<typeof fileListQuerySchema>;
export type CreateOrgBackupInput = z.infer<typeof createOrgBackupSchema>;
export type CreateSystemBackupInput = z.infer<typeof createSystemBackupSchema>;
export type RestoreOrgBackupInput = z.infer<typeof restoreOrgBackupSchema>;
export type CreateAutomationInput = z.infer<typeof createAutomationSchema>;
export type UpdateAutomationInput = z.infer<typeof updateAutomationSchema>;
export type TriggerConfigInput = z.infer<typeof triggerConfigSchema>;
export type ActionConfigInput = z.infer<typeof actionConfigSchema>;
export type GanttViewConfig = z.infer<typeof ganttViewConfigSchema>;
export type GanttZoom = z.infer<typeof ganttZoomSchema>;

// ===========================================
// CHART BLOCK SCHEMAS
// ===========================================

const chartIdSchema = z.string().min(1).max(100).nullable();

/**
 * Chart block node attributes. They come from the shared page document, so every
 * client parses them before use. The block stores ids and settings only, never rows.
 */
export const chartBlockConfigSchema = z.object({
  databaseId: chartIdSchema,
  viewId: chartIdSchema,
  chartType: z.enum(CHART_TYPES),
  groupByPropertyId: chartIdSchema,
  aggregation: z.enum(CHART_AGGREGATIONS),
  valuePropertyId: chartIdSchema,
  datePropertyId: chartIdSchema,
});

export type ChartBlockConfig = z.infer<typeof chartBlockConfigSchema>;

/** A new chart block: nothing picked yet. */
export const DEFAULT_CHART_BLOCK_CONFIG: Readonly<ChartBlockConfig> = Object.freeze({
  databaseId: null,
  viewId: null,
  chartType: 'bar',
  groupByPropertyId: null,
  aggregation: 'count',
  valuePropertyId: null,
  datePropertyId: null,
});

// ===========================================
// ANNOTATION SCHEMAS (images and PDF pages)
// ===========================================

/** Version marker of an annotation stored in page-relative (0-1) coordinates. */
export const ANNOTATION_COORDS_VERSION = 2;

const annotationNumber = z.number().min(-10).max(10_000_000);
const annotationPoints = z.array(annotationNumber).max(20_000);

const annotationBaseShape = {
  id: z.string().min(1).max(100),
  x: annotationNumber,
  y: annotationNumber,
  stroke: z.string().max(50),
  strokeWidth: z.number().min(0).max(10_000),
  opacity: z.number().min(0).max(1),
  createdBy: z.string().max(100),
  createdAt: z.string().max(40),
  /**
   * 2: x, y and sizes are fractions of the target width and height.
   * Absent: a legacy entry in absolute pixels of the natural image size.
   */
  v: z.literal(ANNOTATION_COORDS_VERSION).optional(),
};

/**
 * One drawn annotation. Entries come from the shared page document, so every
 * client parses them with this schema before use.
 */
export const annotationSchema = z.discriminatedUnion('type', [
  z.object({ ...annotationBaseShape, type: z.literal('freehand'), points: annotationPoints }),
  z.object({
    ...annotationBaseShape,
    type: z.literal('rectangle'),
    width: annotationNumber,
    height: annotationNumber,
    fill: z.string().max(50),
  }),
  z.object({
    ...annotationBaseShape,
    type: z.literal('ellipse'),
    radiusX: annotationNumber,
    radiusY: annotationNumber,
    fill: z.string().max(50),
  }),
  z.object({
    ...annotationBaseShape,
    type: z.literal('arrow'),
    points: z.array(annotationNumber).length(4),
  }),
  z.object({
    ...annotationBaseShape,
    type: z.literal('text'),
    text: z.string().max(5000),
    fontSize: z.number().min(0).max(10_000),
    fill: z.string().max(50),
  }),
  z.object({
    ...annotationBaseShape,
    type: z.literal('pin'),
    comment: z.string().max(5000),
    pinNumber: z.number().int().min(0).max(100_000),
  }),
]);

export type Annotation = z.infer<typeof annotationSchema>;

// ===========================================
// PDF BLOCK SCHEMA
// ===========================================

/** PDF block node attributes, parsed by every client before use. */
export const pdfBlockAttrsSchema = z.object({
  fileId: z.string().min(1).max(100).nullable(),
  fileName: z.string().max(255).nullable(),
});

export type PdfBlockAttrs = z.infer<typeof pdfBlockAttrsSchema>;

export const DEFAULT_PDF_BLOCK_ATTRS: Readonly<PdfBlockAttrs> = Object.freeze({
  fileId: null,
  fileName: null,
});

/** The five highlight colours of a PDF block, in toolbar order. */
export const PDF_HIGHLIGHT_COLOURS = ['yellow', 'green', 'blue', 'pink', 'orange'] as const;
export type PdfHighlightColour = (typeof PDF_HIGHLIGHT_COLOURS)[number];

const pdfEntryBaseShape = {
  id: z.string().min(1).max(100),
  createdBy: z.string().max(100),
  createdAt: z.string().max(40),
};

/**
 * A text highlight on one PDF page. start and end are character offsets into
 * the page text (the PDF.js text items joined in order), end excluded. text
 * is the highlighted text when it was made, so a client can tell when the
 * offsets no longer fit the file.
 */
export const pdfHighlightSchema = z
  .object({
    ...pdfEntryBaseShape,
    start: z.number().int().min(0).max(10_000_000),
    end: z.number().int().min(1).max(10_000_000),
    text: z.string().max(20_000),
    colour: z.enum(PDF_HIGHLIGHT_COLOURS),
    /** Plain-text note on the highlight; empty for none. */
    note: z.string().max(5000),
  })
  .refine((h) => h.end > h.start, { message: 'end must be after start' });

export type PdfHighlight = z.infer<typeof pdfHighlightSchema>;

/**
 * A note in the margin of one PDF page. yPosition is a fraction (0-1) of the
 * page height. content is rich text as HTML, sanitised by every client.
 */
export const pdfMarginNoteSchema = z.object({
  ...pdfEntryBaseShape,
  pageNumber: z.number().int().min(1).max(100_000),
  yPosition: z.number().min(0).max(1),
  content: z.string().max(50_000),
});

export type PdfMarginNote = z.infer<typeof pdfMarginNoteSchema>;
