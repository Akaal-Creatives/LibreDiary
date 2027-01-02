import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useTemplatesStore } from '../templates';
import { templatesService } from '@/services/templates.service';
import * as Y from 'yjs';
import type { Template } from '@librediary/shared';
import { openEnvelopeState } from '@/services/e2ee-doc';
import { fromBase64, toBase64 } from '@/services/page-adoption';
import { KEY, cipherOf, holds, textOf } from '@/test/envelope-pages';
import { pageOf } from '@/test/yjs-pages';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';

vi.mock('@/services/templates.service', () => ({
  templatesService: {
    getTemplates: vi.fn(),
    getTemplate: vi.fn(),
    createTemplate: vi.fn(),
    createTemplateFromPage: vi.fn(),
    updateTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    createPageFromTemplate: vi.fn(),
    getBuiltInState: vi.fn(),
  },
}));

const workspace = vi.hoisted(() => ({ contentFormat: 1, locked: false }));
vi.mock('@/composables/useWorkspaceCipher', async (original) => ({
  ...(await (
    await import('@/test/cipher-mocks')
  ).cipherMocks(original, () =>
    workspace.locked ? { kind: 'locked' } : { kind: 'key', key: KEY, keyEpoch: 1 }
  )),
  workspaceEntryCipher: async () => (workspace.locked ? null : cipherOf()),
}));

// Mock localStorage
const localStorageMock = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
};
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

// Mock auth store
vi.mock('../auth', () => ({
  useAuthStore: () => ({
    currentOrganizationId: 'org-1',
    currentOrganization: { id: 'org-1', contentFormat: workspace.contentFormat },
  }),
}));

const mockedService = vi.mocked(templatesService);

describe('useTemplatesStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    Object.assign(workspace, { contentFormat: 1, locked: false });
  });

  // ===========================================
  // FETCH TEMPLATES
  // ===========================================

  describe('fetchTemplates', () => {
    it('should populate templates list', async () => {
      const mockTemplates = [
        {
          id: 'tpl-1',
          organizationId: 'org-1',
          name: 'Meeting Notes',
          description: 'For meetings',
          icon: null,
          category: 'Meeting',
          isBuiltIn: true,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'tpl-2',
          organizationId: 'org-1',
          name: 'Project Plan',
          description: null,
          icon: null,
          category: 'Project',
          isBuiltIn: false,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
      ];

      mockedService.getTemplates.mockResolvedValue({ templates: mockTemplates });

      const store = useTemplatesStore();
      await store.fetchTemplates();

      expect(store.templates).toHaveLength(2);
      expect(store.templates[0]?.name).toBe('Meeting Notes');
    });

    it('should set loading state', async () => {
      mockedService.getTemplates.mockResolvedValue({ templates: [] });

      const store = useTemplatesStore();
      const promise = store.fetchTemplates();

      expect(store.loading).toBe(true);
      await promise;
      expect(store.loading).toBe(false);
    });
  });

  // ===========================================
  // CREATE TEMPLATE
  // ===========================================

  describe('createTemplate', () => {
    it('should add template to list', async () => {
      const newTemplate = {
        id: 'tpl-new',
        organizationId: 'org-1',
        name: 'New Template',
        description: null,
        icon: null,
        category: null,
        isBuiltIn: false,
        createdById: 'user-1',
        createdAt: '',
        updatedAt: '',
      };

      mockedService.createTemplate.mockResolvedValue({ template: newTemplate });

      const store = useTemplatesStore();
      const result = await store.createTemplate({ name: 'New Template' });

      expect(result).toEqual(newTemplate);
      expect(store.templates).toContainEqual(newTemplate);
    });
  });

  // ===========================================
  // CREATE FROM PAGE
  // ===========================================

  describe('createTemplateFromPage', () => {
    it('should create template from page and add to list', async () => {
      const newTemplate = {
        id: 'tpl-from-page',
        organizationId: 'org-1',
        name: 'Page Template',
        description: null,
        icon: '📝',
        category: null,
        isBuiltIn: false,
        createdById: 'user-1',
        createdAt: '',
        updatedAt: '',
      };

      mockedService.createTemplateFromPage.mockResolvedValue({ template: newTemplate });

      const store = useTemplatesStore();
      const result = await store.createTemplateFromPage({
        pageId: 'page-1',
        name: 'Page Template',
      });

      expect(result).toEqual(newTemplate);
      expect(store.templates).toContainEqual(newTemplate);
    });
  });

  // ===========================================
  // UPDATE TEMPLATE
  // ===========================================

  describe('updateTemplate', () => {
    it('should update template in list', async () => {
      const original = {
        id: 'tpl-1',
        organizationId: 'org-1',
        name: 'Old Name',
        description: null,
        icon: null,
        category: null,
        isBuiltIn: false,
        createdById: 'user-1',
        createdAt: '',
        updatedAt: '',
      };

      const updated = { ...original, name: 'New Name' };

      mockedService.getTemplates.mockResolvedValue({ templates: [original] });
      mockedService.updateTemplate.mockResolvedValue({ template: updated });

      const store = useTemplatesStore();
      await store.fetchTemplates();
      await store.updateTemplate('tpl-1', { name: 'New Name' });

      expect(store.templates[0]?.name).toBe('New Name');
    });
  });

  // ===========================================
  // DELETE TEMPLATE
  // ===========================================

  describe('deleteTemplate', () => {
    it('should remove template from list', async () => {
      const template = {
        id: 'tpl-1',
        organizationId: 'org-1',
        name: 'To Delete',
        description: null,
        icon: null,
        category: null,
        isBuiltIn: false,
        createdById: 'user-1',
        createdAt: '',
        updatedAt: '',
      };

      mockedService.getTemplates.mockResolvedValue({ templates: [template] });
      mockedService.deleteTemplate.mockResolvedValue({ message: 'deleted' });

      const store = useTemplatesStore();
      await store.fetchTemplates();
      expect(store.templates).toHaveLength(1);

      await store.deleteTemplate('tpl-1');
      expect(store.templates).toHaveLength(0);
    });
  });

  // ===========================================
  // CREATE PAGE FROM TEMPLATE
  // ===========================================

  describe('createPageFromTemplate', () => {
    it('should call service and return page', async () => {
      const mockPage = {
        id: 'page-new',
        organizationId: 'org-1',
        parentId: null,
        position: 0,
        title: 'Meeting Notes',
        icon: '📝',
        coverUrl: null,
        htmlContent: null,
        isPublic: false,
        publicSlug: null,
        trashedAt: null,
        createdById: 'user-1',
        updatedById: null,
        createdAt: '',
        updatedAt: '',
      };

      mockedService.createPageFromTemplate.mockResolvedValue({ page: mockPage });

      const store = useTemplatesStore();
      const result = await store.createPageFromTemplate('tpl-1');

      expect(result).toEqual(mockPage);
      expect(mockedService.createPageFromTemplate).toHaveBeenCalledWith(
        'org-1',
        'tpl-1',
        undefined
      );
    });
  });

  describe('createPageFromTemplate in a workspace with sealed pages', () => {
    const MARKER = 'Agenda of the meeting';
    const use = (isBuiltIn: boolean) => {
      const store = useTemplatesStore();
      store.templates = [{ id: 'tpl-1', isBuiltIn } as Template];
      return store.createPageFromTemplate('tpl-1', { title: 'Mine' });
    };

    beforeEach(() => {
      workspace.contentFormat = 2;
      const state = toBase64(Y.encodeStateAsUpdate(pageOf([MARKER])));
      mockedService.getBuiltInState.mockResolvedValue({ state });
      mockedService.createPageFromTemplate.mockResolvedValue({ page: { id: 'p' } as never });
    });

    it('sends the content of a built-in template sealed, in the request that makes the page', async () => {
      await use(true);

      expect(mockedService.createPageFromTemplate).toHaveBeenCalledTimes(1);
      const input = mockedService.createPageFromTemplate.mock.calls[0]![2]!;
      expect(input.title).toBe('Mine');
      expect(input.keyEpoch).toBe(1);
      const sealed = fromBase64(input.sealedState!);
      expect(holds(sealed, MARKER)).toBe(false);
      expect(textOf((await openEnvelopeState(sealed, cipherOf())).doc)).toContain(MARKER);
    });

    it('makes no page while the workspace is locked', async () => {
      workspace.locked = true;
      await expect(use(true)).rejects.toBeInstanceOf(WorkspaceLockedError);
      expect(mockedService.createPageFromTemplate).not.toHaveBeenCalled();
    });

    it('lets the server copy a template of a member, and any template in format 1', async () => {
      await use(false);
      workspace.contentFormat = 1;
      await use(true);
      expect(mockedService.getBuiltInState).not.toHaveBeenCalled();
      for (const [, , input] of mockedService.createPageFromTemplate.mock.calls) {
        expect(input).toEqual({ title: 'Mine' });
      }
    });
  });

  // ===========================================
  // FILTERED TEMPLATES
  // ===========================================

  describe('filteredTemplates', () => {
    it('should filter by category', async () => {
      const templates = [
        {
          id: 'tpl-1',
          organizationId: 'org-1',
          name: 'Meeting Notes',
          description: null,
          icon: null,
          category: 'Meeting',
          isBuiltIn: true,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'tpl-2',
          organizationId: 'org-1',
          name: 'Project Plan',
          description: null,
          icon: null,
          category: 'Project',
          isBuiltIn: false,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
      ];

      mockedService.getTemplates.mockResolvedValue({ templates });

      const store = useTemplatesStore();
      await store.fetchTemplates();

      store.categoryFilter = 'Meeting';
      expect(store.filteredTemplates).toHaveLength(1);
      expect(store.filteredTemplates[0]?.name).toBe('Meeting Notes');
    });

    it('should filter by search query', async () => {
      const templates = [
        {
          id: 'tpl-1',
          organizationId: 'org-1',
          name: 'Meeting Notes',
          description: 'For team meetings',
          icon: null,
          category: 'Meeting',
          isBuiltIn: true,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'tpl-2',
          organizationId: 'org-1',
          name: 'Project Plan',
          description: null,
          icon: null,
          category: 'Project',
          isBuiltIn: false,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
      ];

      mockedService.getTemplates.mockResolvedValue({ templates });

      const store = useTemplatesStore();
      await store.fetchTemplates();

      store.searchQuery = 'meeting';
      expect(store.filteredTemplates).toHaveLength(1);
      expect(store.filteredTemplates[0]?.name).toBe('Meeting Notes');
    });
  });

  // ===========================================
  // RESET
  // ===========================================

  describe('reset', () => {
    it('should clear all state', async () => {
      const templates = [
        {
          id: 'tpl-1',
          organizationId: 'org-1',
          name: 'Test',
          description: null,
          icon: null,
          category: 'Meeting',
          isBuiltIn: false,
          createdById: 'user-1',
          createdAt: '',
          updatedAt: '',
        },
      ];

      mockedService.getTemplates.mockResolvedValue({ templates });

      const store = useTemplatesStore();
      await store.fetchTemplates();
      store.categoryFilter = 'Meeting';
      store.searchQuery = 'test';

      store.reset();

      expect(store.templates).toHaveLength(0);
      expect(store.categoryFilter).toBeNull();
      expect(store.searchQuery).toBe('');
      expect(store.loading).toBe(false);
    });
  });
});
