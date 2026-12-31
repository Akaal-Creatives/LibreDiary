import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { checkAccessibility } from '@/test/a11y-helpers';
import { signIn } from '@/test/unlock-fixtures';
import { i18n } from '@/i18n';
import { OtherKeyError, ownFingerprint } from '@/composables/keySharing';
import { useEncryption } from '@/composables/useEncryption';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { encryptionService } from '@/services/encryption.service';
import AccountKeySection from '../AccountKeySection.vue';

vi.mock('@/composables/keySharing', () => ({
  ownFingerprint: vi.fn(),
  OtherKeyError: class OtherKeyError extends Error {},
}));
vi.mock('@/services/encryption.service', () => ({ encryptionService: { getStatus: vi.fn() } }));

const messages = i18n.global.messages.value['en-GB'].keyShares;
const DIGITS = '12345 23456 34567 45678 56789 67890';

describe('AccountKeySection', () => {
  const encryption = useEncryption();
  let wrapper: VueWrapper;

  beforeEach(() => {
    setActivePinia(createPinia());
    signIn();
    encryption.clearKeys();
    encryption.isSetUp.value = false;
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: true });
    vi.mocked(ownFingerprint).mockReset().mockResolvedValue(DIGITS);
  });

  afterEach(() => {
    wrapper.unmount();
    signIn().user = null;
    vi.restoreAllMocks();
  });

  async function mountSection(unlocked: boolean) {
    encryption.isUnlocked.value = unlocked;
    wrapper = mount(AccountKeySection, { attachTo: document.body });
    await flushPromises();
  }

  it('shows the fingerprint, how to compare it, and that it changes once', async () => {
    await mountSection(true);
    expect(wrapper.get('[data-testid="key-fingerprint"]').text()).toBe(DIGITS);
    expect(wrapper.text()).toContain(messages.ownCompare);
    expect(wrapper.text()).toContain(messages.changesOnce);
  });

  it('asks to unlock while locked, and shows the fingerprint after it', async () => {
    await mountSection(false);
    expect(ownFingerprint).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="fingerprint-unlock"]').trigger('click');
    expect(useUnlockPrompt().open.value).toBe(true);
    encryption.isUnlocked.value = true;
    await flushPromises();
    expect(wrapper.get('[data-testid="key-fingerprint"]').text()).toBe(DIGITS);
  });

  it('takes the fingerprint away at a lock', async () => {
    await mountSection(true);
    encryption.isUnlocked.value = false;
    await flushPromises();
    expect(wrapper.find('[data-testid="key-fingerprint"]').exists()).toBe(false);
  });

  it('is absent for a user with no encryption keys', async () => {
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: false });
    await mountSection(false);
    expect(wrapper.find('section').exists()).toBe(false);
  });

  it('warns, and shows no digits, when the server has another key', async () => {
    vi.mocked(ownFingerprint).mockRejectedValue(new OtherKeyError());
    await mountSection(true);
    expect(wrapper.get('[role="alert"]').text()).toBe(messages.ownMismatch);
    expect(wrapper.find('[data-testid="key-fingerprint"]').exists()).toBe(false);
  });

  it('says so when the key cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(ownFingerprint).mockRejectedValue(new Error('offline'));
    await mountSection(true);
    expect(wrapper.get('[role="alert"]').text()).toBe(messages.ownUnread);
  });

  it('has no axe violation', async () => {
    await mountSection(true);
    await checkAccessibility(wrapper);
  });
});
