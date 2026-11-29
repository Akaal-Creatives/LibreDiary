import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const { auth } = vi.hoisted(() => ({
  auth: { currentOrganization: null as { isEncrypted: boolean } | null },
}));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }));
vi.mock('@/stores/templates', () => ({
  useTemplatesStore: () => ({
    fetchTemplates: vi.fn(),
    importFromNotion: vi.fn(),
    loading: false,
    filteredTemplates: [],
    searchQuery: '',
    categoryFilter: null,
  }),
}));

import TemplateLibrary from '../TemplateLibrary.vue';

beforeEach(() => {
  auth.currentOrganization = { isEncrypted: false };
});

describe('TemplateLibrary: Notion import', () => {
  it('opens the import panel only when asked', async () => {
    const wrapper = mount(TemplateLibrary);
    expect(wrapper.find('.notion-import').exists()).toBe(false);

    await wrapper.get('[data-testid="notion-import-open"]').trigger('click');
    await flushPromises();
    await vi.dynamicImportSettled();
    await flushPromises();
    expect(wrapper.find('.notion-import').exists()).toBe(true);
    expect(wrapper.find('[data-testid="notion-import-open"]').exists()).toBe(false);
  });

  it('offers no import in an end-to-end encrypted workspace', () => {
    auth.currentOrganization = { isEncrypted: true };
    const wrapper = mount(TemplateLibrary);
    expect(wrapper.find('[data-testid="notion-import-open"]').exists()).toBe(false);
  });

  it('loads the panel code lazily, not with the library', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const source = readFileSync(join(process.cwd(), 'src/components/TemplateLibrary.vue'), 'utf8');
    expect(source).toContain("defineAsyncComponent(() => import('./NotionImportPanel.vue'))");
    expect(source).not.toMatch(/import NotionImportPanel from/);
  });
});
