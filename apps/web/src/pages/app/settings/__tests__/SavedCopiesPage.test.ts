import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, RouterLinkStub } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import axe from 'axe-core';

const { mockAuthStore, mockPages, mockToast } = vi.hoisted(() => ({
  mockAuthStore: { currentOrganizationId: 'org-1' as string | null },
  mockPages: {
    getSavedCopiesSummary: vi.fn(),
    deleteSavedCopiesBefore: vi.fn(),
  },
  mockToast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/stores', () => ({ useAuthStore: () => mockAuthStore }));
vi.mock('@/services/pages.service', () => ({ pagesService: mockPages }));
vi.mock('@/composables', () => ({ useToast: () => mockToast }));
vi.mock('@/components/ui/ConfirmDialog.vue', () => ({
  default: defineComponent({
    props: ['open', 'title', 'message', 'confirmText', 'variant'],
    emits: ['confirm', 'cancel'],
    setup(props, { emit }) {
      return () =>
        props.open
          ? h('div', { 'data-test': 'confirm' }, [
              h('p', { 'data-test': 'confirm-message' }, props.message),
              h('button', { 'data-test': 'confirm-yes', onClick: () => emit('confirm') }, 'yes'),
              h('button', { 'data-test': 'confirm-no', onClick: () => emit('cancel') }, 'no'),
            ])
          : null;
    },
  }),
}));

import SavedCopiesPage from '../SavedCopiesPage.vue';

const SUMMARY = {
  count: 1234,
  totalBytes: 3 * 1024 * 1024,
  waitingPages: [
    { id: 'p1', title: 'Weekly notes', updatedAt: '2026-12-01T10:00:00.000Z' },
    { id: 'p2', title: '', updatedAt: '2026-12-02T10:00:00.000Z' },
  ],
};

function mountPage() {
  return mount(SavedCopiesPage, {
    attachTo: document.body,
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
}

describe('SavedCopiesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthStore.currentOrganizationId = 'org-1';
    mockPages.getSavedCopiesSummary.mockResolvedValue(structuredClone(SUMMARY));
    mockPages.deleteSavedCopiesBefore.mockResolvedValue({ deleted: 7 });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows the count, the size and the pages that wait for a choice', async () => {
    const wrapper = mountPage();
    await flushPromises();

    expect(mockPages.getSavedCopiesSummary).toHaveBeenCalledWith('org-1');
    expect(wrapper.get('[data-test="copy-count"]').text()).toBe('1,234');
    expect(wrapper.get('[data-test="copy-size"]').text()).toMatch(/^3\s?MB$/);
    const links = wrapper.findAllComponents(RouterLinkStub);
    expect(links.map((link) => link.props('to'))).toEqual([
      { name: 'page', params: { pageId: 'p1' } },
      { name: 'page', params: { pageId: 'p2' } },
    ]);
    expect(links.map((link) => link.text())).toEqual(['Weekly notes', 'Untitled']);
  });

  it('says so when no page waits for a choice', async () => {
    mockPages.getSavedCopiesSummary.mockResolvedValue({ ...SUMMARY, waitingPages: [] });
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('[data-test="waiting-pages"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="no-waiting"]').text()).toBe('No page waits for a choice.');
  });

  it('shows an error when the summary cannot be loaded', async () => {
    mockPages.getSavedCopiesSummary.mockRejectedValue(new Error('403'));
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.get('[data-test="load-error"]').attributes('role')).toBe('alert');
    expect(wrapper.find('[data-test="delete"]').exists()).toBe(false);
  });

  it('deletes nothing until the admin confirms, and sends the start of the day as UTC', async () => {
    const wrapper = mountPage();
    await flushPromises();
    const button = wrapper.get('[data-test="delete"]');
    expect(button.attributes('disabled')).toBeDefined();

    await wrapper.get('[data-test="cutoff"]').setValue('2026-11-15');
    expect(button.attributes('disabled')).toBeUndefined();
    await wrapper.get('form').trigger('submit');

    expect(mockPages.deleteSavedCopiesBefore).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="confirm-message"]').text()).toContain('You cannot undo this.');
    expect(wrapper.get('[data-test="confirm-message"]').text()).toContain('2026');

    await wrapper.get('[data-test="confirm-yes"]').trigger('click');
    await flushPromises();

    expect(mockPages.deleteSavedCopiesBefore).toHaveBeenCalledWith(
      'org-1',
      new Date('2026-11-15T00:00:00').toISOString()
    );
    expect(mockToast.success).toHaveBeenCalledWith('Deleted 7 saved copies');
    expect(mockPages.getSavedCopiesSummary).toHaveBeenCalledTimes(2);
  });

  it('deletes nothing when the admin cancels', async () => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.get('[data-test="cutoff"]').setValue('2026-11-15');
    await wrapper.get('form').trigger('submit');
    await wrapper.get('[data-test="confirm-no"]').trigger('click');
    await flushPromises();

    expect(mockPages.deleteSavedCopiesBefore).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="confirm"]').exists()).toBe(false);
  });

  it.each([
    ['a day in the future', '2999-01-01'],
    ['no day', ''],
  ])('keeps the delete button off for %s', async (_name, day) => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.get('[data-test="cutoff"]').setValue(day);

    expect(wrapper.get('[data-test="delete"]').attributes('disabled')).toBeDefined();
  });

  it('keeps the delete button off when there is nothing to delete', async () => {
    mockPages.getSavedCopiesSummary.mockResolvedValue({ ...SUMMARY, count: 0 });
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.get('[data-test="cutoff"]').setValue('2026-11-15');

    expect(wrapper.get('[data-test="delete"]').attributes('disabled')).toBeDefined();
  });

  it('tells the admin when the delete fails', async () => {
    mockPages.deleteSavedCopiesBefore.mockRejectedValue(new Error('500'));
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.get('[data-test="cutoff"]').setValue('2026-11-15');
    await wrapper.get('form').trigger('submit');
    await wrapper.get('[data-test="confirm-yes"]').trigger('click');
    await flushPromises();

    expect(mockToast.error).toHaveBeenCalledWith('The saved copies were not deleted. Try again.');
  });

  it('has no accessibility violations', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const results = await axe.run(wrapper.element, {
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });
});
