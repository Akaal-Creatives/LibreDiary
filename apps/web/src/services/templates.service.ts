import { api } from './api';
import type { UploadProgressCallback } from './api';
import type { Template, Page } from '@librediary/shared';

// ===========================================
// TYPES
// ===========================================

export interface CreateTemplateInput {
  name: string;
  description?: string;
  icon?: string;
  category?: string;
}

export interface CreateTemplateFromPageInput {
  pageId: string;
  name?: string;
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

export interface NotionImportResult {
  templates: { id: string; name: string }[];
  summary: {
    pages: number;
    images: number;
    tables: number;
    /** What the import left out, with how often, e.g. { "sub-page": 3 }. */
    skipped: Record<string, number>;
  };
}

export interface UseTemplateInput {
  title?: string;
  parentId?: string | null;
  /** The content of a built-in template, sealed (base64): see built-in-template.ts. */
  sealedState?: string;
  /** The number of the workspace key that sealed `sealedState`. */
  keyEpoch?: number;
}

// ===========================================
// SERVICE
// ===========================================

export const templatesService = {
  async getTemplates(
    orgId: string,
    options?: GetTemplatesOptions
  ): Promise<{ templates: Template[] }> {
    const params = new URLSearchParams();
    if (options?.category) params.set('category', options.category);
    if (options?.search) params.set('search', options.search);
    const query = params.toString();
    const url = `/organizations/${orgId}/templates${query ? `?${query}` : ''}`;
    return api.get<{ templates: Template[] }>(url);
  },

  async getTemplate(orgId: string, templateId: string): Promise<{ template: Template }> {
    return api.get<{ template: Template }>(`/organizations/${orgId}/templates/${templateId}`);
  },

  /** The Yjs state (base64) of a built-in template: public content, so it is not encrypted. */
  async getBuiltInState(orgId: string, templateId: string): Promise<{ state: string }> {
    return api.get<{ state: string }>(`/organizations/${orgId}/templates/${templateId}/yjs-state`);
  },

  async createTemplate(orgId: string, input: CreateTemplateInput): Promise<{ template: Template }> {
    return api.post<{ template: Template }>(`/organizations/${orgId}/templates`, input);
  },

  async createTemplateFromPage(
    orgId: string,
    input: CreateTemplateFromPageInput
  ): Promise<{ template: Template }> {
    return api.post<{ template: Template }>(`/organizations/${orgId}/templates/from-page`, input);
  },

  async updateTemplate(
    orgId: string,
    templateId: string,
    input: UpdateTemplateInput
  ): Promise<{ template: Template }> {
    return api.patch<{ template: Template }>(
      `/organizations/${orgId}/templates/${templateId}`,
      input
    );
  },

  async deleteTemplate(orgId: string, templateId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/organizations/${orgId}/templates/${templateId}`);
  },

  /**
   * Import a Notion export zip as templates. Send the same `idempotencyKey` when
   * retrying the same file, so a retry never creates the templates twice.
   */
  async importNotion(
    orgId: string,
    file: File,
    idempotencyKey: string,
    onProgress?: UploadProgressCallback
  ): Promise<NotionImportResult> {
    const formData = new FormData();
    formData.append('file', file);
    return api.upload<NotionImportResult>(
      `/organizations/${orgId}/templates/import/notion`,
      formData,
      onProgress,
      { 'Idempotency-Key': idempotencyKey }
    );
  },

  async seedBuiltInTemplates(orgId: string): Promise<{ created: number }> {
    return api.post<{ created: number }>(`/organizations/${orgId}/templates/seed`, {});
  },

  async createPageFromTemplate(
    orgId: string,
    templateId: string,
    input?: UseTemplateInput
  ): Promise<{ page: Page }> {
    return api.post<{ page: Page }>(
      `/organizations/${orgId}/templates/${templateId}/use`,
      input ?? {}
    );
  },
};
