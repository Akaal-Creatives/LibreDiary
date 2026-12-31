// @vitest-environment jsdom
/** The guard of the real router when the server does not say whether the session is valid. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';

const { getCurrentUser } = vi.hoisted(() => ({ getCurrentUser: vi.fn() }));
vi.mock('@/services', () => ({
  authService: { getCurrentUser },
  setupService: { getStatus: async () => ({ setupRequired: false }) },
}));
vi.mock('@/layouts/AppLayout.vue', () => ({ default: { template: '<main>the app</main>' } }));
vi.mock('@/pages/app/PageView.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/pages/app/DashboardPage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/pages/LoginPage.vue', () => ({ default: { template: '<form>sign in</form>' } }));
vi.mock('@/components/ui/ToastContainer.vue', () => ({ default: { template: '<div />' } }));

/** The modules are new for each test, so the error is made from the class of that test. */
async function refused(code: string, status?: number, retryAfterMs?: number) {
  const { ApiError } = await import('@/services/api');
  return new ApiError(code, 'no', undefined, status ? { status, retryAfterMs } : undefined);
}
const session = {
  user: { id: 'u1', onboardingCompletedAt: '2026-12-01T00:00:00.000Z' },
  organizations: [],
  memberships: [],
};

/** The app as after a page load at `path`. */
async function load(path: string) {
  window.history.replaceState({}, '', path);
  const pinia = createPinia();
  setActivePinia(pinia);
  const { default: router } = await import('../index');
  const { default: App } = await import('@/App.vue');
  const { i18n } = await import('@/i18n');
  const wrapper = mount(App, { global: { plugins: [pinia, i18n, router] } });
  await settle();
  return { wrapper, router };
}

/** Let the lazy pages load. No timer runs: vi.dynamicImportSettled() would run them. */
async function settle() {
  for (let i = 0; i < 100; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('router guard with an unknown session', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    getCurrentUser.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['a 429', 'RATE_LIMIT_EXCEEDED', 429, 30_000],
    ['a 503', 'PARSE_ERROR', 503, 30_000],
    ['no network', 'NETWORK_ERROR', undefined, undefined],
  ])(
    'keeps the address after %s, shows no page, and opens it after the retry',
    async (_n, error) => {
      getCurrentUser.mockRejectedValueOnce(error).mockResolvedValue(session);
      const { wrapper, router } = await load('/app/page/p1');

      expect(window.location.pathname).toBe('/app/page/p1');
      expect(wrapper.find('[data-test="session-check"]').exists()).toBe(true);
      expect(wrapper.text()).not.toContain('the app');
      expect(wrapper.text()).not.toContain('sign in');

      await vi.advanceTimersByTimeAsync(30_000);
      await settle();

      expect(router.currentRoute.value.fullPath).toBe('/app/page/p1');
      expect(wrapper.text()).toContain('the app');
      expect(wrapper.find('[data-test="session-check"]').exists()).toBe(false);
      wrapper.unmount();
    }
  );

  it('checks at once when the person asks for it', async () => {
    getCurrentUser
      .mockRejectedValueOnce(await refused('REFUSED', 429, 60_000))
      .mockResolvedValue(session);
    const { wrapper } = await load('/app/page/p1');

    await wrapper.find('[data-test="session-check"] button').trigger('click');
    await settle();

    expect(wrapper.text()).toContain('the app');
    wrapper.unmount();
  });

  it('does not show the sign-in form for the start address', async () => {
    getCurrentUser
      .mockRejectedValueOnce(await refused('REFUSED', 429, 1_000))
      .mockResolvedValue(session);
    const { wrapper, router } = await load('/');
    expect(wrapper.text()).not.toContain('sign in');

    await vi.advanceTimersByTimeAsync(1_000);
    await settle();

    expect(router.currentRoute.value.name).toBe('dashboard');
    wrapper.unmount();
  });

  it('opens the sign-in page that the person asked for', async () => {
    getCurrentUser.mockRejectedValue(await refused('REFUSED', 429, 30_000));
    const { wrapper } = await load('/login');

    expect(wrapper.text()).toContain('sign in');
    expect(wrapper.find('[data-test="session-check"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('sends the person to the sign-in page after a 401', async () => {
    getCurrentUser.mockRejectedValue(await refused('REFUSED', 401));
    const { wrapper, router } = await load('/app/page/p1');

    expect(router.currentRoute.value.fullPath).toBe('/login?redirect=/app/page/p1');
    wrapper.unmount();
  });
});
