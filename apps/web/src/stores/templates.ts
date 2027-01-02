import { defineStore } from 'pinia';
import { sealAndSend } from '@/composables/useWorkspaceCipher';
import type { WorkspaceKey } from '@/services/workspace-key';
import { ref, computed } from 'vue';
import type { Template, Page } from '@librediary/shared';
import { templatesService } from '@/services/templates.service';
import { syncFormatOf } from '@/services/sync-format';
import type {
  CreateTemplateInput,
  CreateTemplateFromPageInput,
  UpdateTemplateInput,
  UseTemplateInput,
  NotionImportResult,
} from '@/services/templates.service';
import type { UploadProgressCallback } from '@/services/api';
import { useAuthStore } from './auth';

export const useTemplatesStore = defineStore('templates', () => {
  // ===========================================
  // STATE
  // ===========================================

  const templates = ref<Template[]>([]);
  const loading = ref(false);
  const categoryFilter = ref<string | null>(null);
  const searchQuery = ref('');

  // ===========================================
  // GETTERS
  // ===========================================

  const filteredTemplates = computed(() => {
    let result = templates.value;

    if (categoryFilter.value) {
      result = result.filter((t) => t.category === categoryFilter.value);
    }

    if (searchQuery.value) {
      const query = searchQuery.value.toLowerCase();
      result = result.filter(
        (t) =>
          t.name.toLowerCase().includes(query) ||
          (t.description && t.description.toLowerCase().includes(query))
      );
    }

    return result;
  });

  const categories = computed(() => {
    const cats = new Set<string>();
    for (const t of templates.value) {
      if (t.category) cats.add(t.category);
    }
    return Array.from(cats).sort();
  });

  const builtInTemplates = computed(() => templates.value.filter((t) => t.isBuiltIn));

  const userTemplates = computed(() => templates.value.filter((t) => !t.isBuiltIn));

  // ===========================================
  // HELPERS
  // ===========================================

  function getOrgId(): string {
    const authStore = useAuthStore();
    if (!authStore.currentOrganizationId) {
      throw new Error('No organisation selected');
    }
    return authStore.currentOrganizationId;
  }

  /** The server cannot make a sealed page from a built-in template, which is readable. */
  function needsSeal(templateId: string): boolean {
    const org = useAuthStore().currentOrganization;
    const template = templates.value.find(({ id }) => id === templateId);
    return !!org && syncFormatOf(org) === 'envelope' && template?.isBuiltIn === true;
  }

  /** Loaded when it is needed: it brings Yjs along. */
  async function sealState(orgId: string, templateId: string, key: WorkspaceKey) {
    const { sealedBuiltInState } = await import('@/services/built-in-template');
    return sealedBuiltInState(orgId, templateId, key);
  }

  // ===========================================
  // ACTIONS
  // ===========================================

  async function fetchTemplates(): Promise<void> {
    const orgId = getOrgId();
    loading.value = true;
    try {
      const data = await templatesService.getTemplates(orgId);
      templates.value = data.templates;
    } finally {
      loading.value = false;
    }
  }

  async function createTemplate(input: CreateTemplateInput): Promise<Template> {
    const orgId = getOrgId();
    const data = await templatesService.createTemplate(orgId, input);
    templates.value.push(data.template);
    return data.template;
  }

  async function createTemplateFromPage(input: CreateTemplateFromPageInput): Promise<Template> {
    const orgId = getOrgId();
    const data = await templatesService.createTemplateFromPage(orgId, input);
    templates.value.push(data.template);
    return data.template;
  }

  async function updateTemplate(templateId: string, input: UpdateTemplateInput): Promise<Template> {
    const orgId = getOrgId();
    const data = await templatesService.updateTemplate(orgId, templateId, input);
    const index = templates.value.findIndex((t) => t.id === templateId);
    if (index !== -1) {
      templates.value[index] = data.template;
    }
    return data.template;
  }

  async function deleteTemplate(templateId: string): Promise<void> {
    const orgId = getOrgId();
    await templatesService.deleteTemplate(orgId, templateId);
    templates.value = templates.value.filter((t) => t.id !== templateId);
  }

  async function createPageFromTemplate(
    templateId: string,
    input?: UseTemplateInput
  ): Promise<Page> {
    const orgId = getOrgId();
    const create = (request?: UseTemplateInput) =>
      templatesService.createPageFromTemplate(orgId, templateId, request);
    const data = needsSeal(templateId)
      ? await sealAndSend(
          orgId,
          (key) => sealState(orgId, templateId, key),
          (sealed) => create({ ...input, ...sealed })
        )
      : await create(input);
    return data.page;
  }

  async function importFromNotion(
    file: File,
    idempotencyKey: string,
    onProgress?: UploadProgressCallback
  ): Promise<NotionImportResult> {
    const orgId = getOrgId();
    const result = await templatesService.importNotion(orgId, file, idempotencyKey, onProgress);
    await fetchTemplates();
    return result;
  }

  function reset() {
    templates.value = [];
    loading.value = false;
    categoryFilter.value = null;
    searchQuery.value = '';
  }

  return {
    // State
    templates,
    loading,
    categoryFilter,
    searchQuery,
    // Getters
    filteredTemplates,
    categories,
    builtInTemplates,
    userTemplates,
    // Actions
    fetchTemplates,
    createTemplate,
    createTemplateFromPage,
    updateTemplate,
    deleteTemplate,
    createPageFromTemplate,
    importFromNotion,
    reset,
  };
});
