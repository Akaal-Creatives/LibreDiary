import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

/** What the fake collaboration providers did, in order. */
const events = vi.hoisted(() => [] as string[]);

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: vi.fn().mockImplementation(function (
    this: { destroy: () => void },
    { name }: { name: string }
  ) {
    events.push(`open ${name}`);
    this.destroy = () => events.push(`destroy ${name}`);
  }),
}));
// These tests are about other behaviour: the page is never compared
vi.mock('@/services/page-adoption', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  adoptOnOpen: vi.fn().mockResolvedValue({ kind: 'skipped', reason: 'off' }),
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ params: {} }),
}));
vi.mock('@/services/pages.service', () => ({
  pagesService: {
    // A page syncs only once its fetched state says so
    getPage: vi.fn(async (_org: string, id: string) => ({
      page: { id, title: id, htmlContent: '', syncState: 'SYNCED', yjsLineage: 'L1' },
    })),
  },
}));
vi.mock('@/components/editor', () => ({
  TiptapEditor: { template: '<div />' },
  AiBubbleMenu: { template: '<div />' },
}));
vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/PageCoverImage.vue', () => ({ default: { template: '<div />' } }));

import PageView from '../PageView.vue';
import { useAuthStore } from '@/stores';
import { pagesService } from '@/services/pages.service';

describe('PageView page switch', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_URL', 'http://localhost:3000');
    setActivePinia(createPinia());
    useAuthStore().currentOrganizationId = 'org-1';
    events.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('connects each page the user switches to, and closes the one left', async () => {
    const wrapper = mount(PageView, { props: { pageId: 'a' } });
    const opened = (id: string) =>
      vi.waitFor(() => expect(events).toContain(`open org-1/${id}/L1`));
    await opened('a');
    await wrapper.setProps({ pageId: 'b' });
    await opened('b');
    await wrapper.setProps({ pageId: 'c' });
    await opened('c');
    await flushPromises();
    wrapper.unmount();

    expect(events).toEqual([
      'open org-1/a/L1',
      'destroy org-1/a/L1',
      'open org-1/b/L1',
      'destroy org-1/b/L1',
      'open org-1/c/L1',
      'destroy org-1/c/L1',
    ]);
  });

  it.each([
    ['a LEGACY page', { syncState: 'LEGACY', yjsLineage: null }],
    ['a page that waits for a choice', { syncState: 'NEEDS_CHOICE', yjsLineage: 'L1' }],
    ['a page with no sync state', {}],
  ])('opens no provider for %s', async (_case, fields) => {
    vi.mocked(pagesService.getPage).mockImplementationOnce(
      async () => ({ page: { id: 'a', title: 'A', htmlContent: '<p>x</p>', ...fields } }) as never
    );

    const wrapper = mount(PageView, { props: { pageId: 'a' } });
    await vi.waitFor(() => expect(wrapper.find('.page-title').text()).toBe('A'));
    // The local copy loads before a provider could be made
    await new Promise((resolve) => setTimeout(resolve, 50));
    await flushPromises();

    expect(events).toEqual([]);
    expect(wrapper.text()).not.toContain('Collaboration failed');
    wrapper.unmount();
  });
});
