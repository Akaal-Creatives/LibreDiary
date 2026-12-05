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
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ params: {} }),
}));
vi.mock('@/services/pages.service', () => ({
  pagesService: { getPage: vi.fn(() => new Promise(() => {})) },
}));
vi.mock('@/components/editor', () => ({
  TiptapEditor: { template: '<div />' },
  AiBubbleMenu: { template: '<div />' },
}));
vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/PageCoverImage.vue', () => ({ default: { template: '<div />' } }));

import PageView from '../PageView.vue';
import { useAuthStore } from '@/stores';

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
    await flushPromises();

    await wrapper.setProps({ pageId: 'b' });
    await flushPromises();
    await wrapper.setProps({ pageId: 'c' });
    await flushPromises();
    wrapper.unmount();

    expect(events).toEqual([
      'open org-1/a',
      'destroy org-1/a',
      'open org-1/b',
      'destroy org-1/b',
      'open org-1/c',
      'destroy org-1/c',
    ]);
  });
});
