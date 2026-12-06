import { vi } from 'vitest';
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { i18n } from '@/i18n';
import { markHeldCopy } from '@/services/held-index';
import { openLocalDb } from '@/services/local-db';
import HeldCopiesList from '../HeldCopiesList.vue';

const auth = { user: { id: 'user-1' }, currentOrganizationId: 'org-1' };
const pages = new Map([['page-a', { title: 'Plans for May' }]]);

vi.mock('@/stores', () => ({
  useAuthStore: () => auth,
  usePagesStore: () => ({ pages }),
}));

const adoption = vi.hoisted(() => ({ off: false }));
vi.mock('@/services/page-adoption', () => ({ isAdoptionOff: () => adoption.off }));

const mountList = () =>
  mount(HeldCopiesList, {
    global: { plugins: [i18n], stubs: { 'router-link': { template: '<a><slot /></a>' } } },
  });

beforeEach(async () => {
  adoption.off = false;
  await (await openLocalDb('user-1')).clear('meta');
});

describe('HeldCopiesList', () => {
  it('shows nothing, not even its words, when this device holds nothing', async () => {
    const wrapper = mountList();
    await flushPromises();
    expect(wrapper.find('[data-test="held-copies"]').exists()).toBe(false);
    expect(wrapper.text()).toBe('');
  });

  it('shows nothing while live sync is off, even when a copy is held', async () => {
    adoption.off = true;
    await markHeldCopy('user-1', 'org-1', 'page-a');
    const wrapper = mountList();
    await flushPromises();
    expect(wrapper.find('[data-test="held-copies"]').exists()).toBe(false);
  });

  it('lists a held copy by the name of its page', async () => {
    await markHeldCopy('user-1', 'org-1', 'page-a');
    const wrapper = mountList();
    await vi.waitFor(() => expect(wrapper.text()).toContain('Plans for May'));
    expect(wrapper.text()).toContain('Copy of the page');
    expect(wrapper.find('a').text()).toBe('Open the page');
  });

  it('gives a page of another workspace a plain name and no link', async () => {
    await markHeldCopy('user-1', 'org-2', 'page-z');
    const wrapper = mountList();
    await vi.waitFor(() => expect(wrapper.text()).toContain('Copy of the page'));
    expect(wrapper.text()).toContain('A page');
    expect(wrapper.find('a').exists()).toBe(false);
  });
});
