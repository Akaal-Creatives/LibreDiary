import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive } from 'vue';
import { i18n } from '@/i18n';
import OfflineSettingsSection from '../OfflineSettingsSection.vue';

const MB = 1024 * 1024;

const store = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@/stores', () => ({
  useOfflineStore: () => store.current,
  useAuthStore: () => ({ user: null, currentOrganizationId: null }),
  usePagesStore: () => ({ pages: new Map() }),
}));

function mountWith(keptMb: number, usedMb: number) {
  store.current = reactive({
    settings: { cacheLimitBytes: 10 * MB, autoSync: true },
    keptBytes: keptMb * MB,
    usedBytes: usedMb * MB,
    keptOverLimit: keptMb > 10,
    refresh: vi.fn().mockResolvedValue(undefined),
  });
  return mount(OfflineSettingsSection, { global: { plugins: [i18n] } });
}

function width(wrapper: ReturnType<typeof mountWith>, selector: string): string {
  return (wrapper.get(selector).element as HTMLElement).style.width;
}

describe('OfflineSettingsSection', () => {
  let wrapper: ReturnType<typeof mountWith>;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper.unmount());

  it('names both sizes while the kept pages are over the limit', async () => {
    wrapper = mountWith(12.5, 13);
    await flushPromises();

    expect(wrapper.get('[role="status"]').text()).toBe(
      'Your kept pages use 12.5 MB, more than the 10.0 MB limit. Raise the limit or stop keeping a page. No kept page is deleted.'
    );
  });

  it('shows no warning within the limit', () => {
    wrapper = mountWith(5, 8);

    expect(wrapper.find('[role="status"]').exists()).toBe(false);
  });

  it('keeps the bar within 100 percent', () => {
    wrapper = mountWith(8, 15);
    expect(width(wrapper, '.usage-kept')).toBe('80%');
    expect(width(wrapper, '.usage-other')).toBe('20%');
    wrapper.unmount();

    wrapper = mountWith(12, 15);
    expect(width(wrapper, '.usage-kept')).toBe('100%');
    expect(width(wrapper, '.usage-other')).toBe('0%');
  });
});
