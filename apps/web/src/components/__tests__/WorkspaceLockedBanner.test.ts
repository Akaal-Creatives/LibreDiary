import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { signIn } from '@/test/unlock-fixtures';
import { checkAccessibility } from '@/test/a11y-helpers';
import { i18n } from '@/i18n';
import WorkspaceLockedBanner from '../WorkspaceLockedBanner.vue';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { useAuthStore } from '@/stores/auth';
import { encryptionService } from '@/services/encryption.service';

vi.mock('@/services/encryption.service', () => ({
  encryptionService: { getStatus: vi.fn() },
}));

const messages = i18n.global.messages.value['en-GB'].encryption;

describe('WorkspaceLockedBanner', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: true });
  });

  afterEach(() => {
    useAuthStore().user = null;
    document.body.innerHTML = '';
  });

  const mountBanner = () =>
    mount(WorkspaceLockedBanner, { attachTo: document.body, global: { plugins: [i18n] } });

  it('is absent for a workspace that is not encrypted', () => {
    signIn([false]);
    expect(mountBanner().find('[role="status"]').exists()).toBe(false);
  });

  it('shows while locked and the dialog is closed, and its button opens the dialog', async () => {
    signIn();
    const wrapper = mountBanner();
    const banner = wrapper.get('[role="status"]');
    expect(banner.text()).toContain(messages.lockedBanner);

    await wrapper.get('button').trigger('click');

    expect(useUnlockPrompt().open.value).toBe(true);
    expect(banner.isVisible()).toBe(false);
  });

  it('asks a member without a passphrase to set one, with no Unlock button', async () => {
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: false });
    signIn();
    const wrapper = mountBanner();
    await useUnlockPrompt().autoPrompt();
    await flushPromises();

    expect(wrapper.text()).toContain(messages.lockedBannerNoSetup);
    expect(wrapper.find('[data-testid="banner-setup"]').text()).toBe(messages.setupAction);
    expect(wrapper.find('[data-testid="banner-unlock"]').exists()).toBe(false);
  });

  it('has no axe violation', async () => {
    signIn();
    await checkAccessibility(mountBanner());
  });
});
