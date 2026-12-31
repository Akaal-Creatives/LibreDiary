import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { signIn } from '@/test/unlock-fixtures';
import { checkAccessibility } from '@/test/a11y-helpers';
import { i18n } from '@/i18n';
import WorkspaceLockedBanner from '../WorkspaceLockedBanner.vue';
import UnlockWorkspaceDialog from '../UnlockWorkspaceDialog.vue';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { useEncryption } from '@/composables/useEncryption';
import { useAuthStore } from '@/stores/auth';
import { viewEpoch } from '@/composables/viewEpoch';
import { ApiError } from '@/services/api';
import { encryptionService } from '@/services/encryption.service';

vi.mock('@/services/encryption.service', () => ({
  encryptionService: {
    getStatus: vi.fn(),
    getData: vi.fn(),
    getWorkspaceKeyShare: vi.fn(),
    setup: vi.fn(),
  },
}));
vi.mock('@/composables/keyUpgrade', () => ({ startKeyUpgrade: vi.fn() }));
vi.mock('@/services/local-wipe', () => ({ wipeLocalData: vi.fn() }));
vi.mock('@librediary/shared/crypto', () => ({
  deriveKeyFromPassphrase: async () => ({ key: new Uint8Array(32), salt: new Uint8Array(16) }),
  deriveKeyFromPassphraseWithSalt: async () => new Uint8Array(32),
  generateKeyPair: async () => ({
    publicKey: new Uint8Array(32),
    privateKey: new Uint8Array(32),
  }),
  wrapKey: async () => new Uint8Array(48),
  unwrapKey: async () => new Uint8Array(32),
  generateRecoveryKey: async () => ({
    recoveryKey: 'RECOVERY-KEY-1234',
    salt: new Uint8Array(16),
    encryptedMasterKey: { version: 1, iv: new Uint8Array(12), ciphertext: new Uint8Array(48) },
  }),
  generateHybridKeyPair: async () => ({
    publicKey: new Uint8Array(1216),
    privateKey: new Uint8Array(32),
  }),
  openKeyShare: async () => new Uint8Array(32).fill(3),
}));

const messages = i18n.global.messages.value['en-GB'].encryption;

const $ = <T extends Element = HTMLElement>(selector: string) =>
  document.body.querySelector<T>(selector);
const byId = <T extends HTMLElement = HTMLElement>(id: string) => $<T>(`[data-testid="${id}"]`);
const banner = () => $('.locked-banner');
const setupDialog = () => $('[aria-labelledby="setup-modal-title"]');

async function type(id: string, value: string) {
  const input = byId<HTMLInputElement>(id)!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await flushPromises();
}

async function click(id: string) {
  byId(id)!.click();
  await flushPromises();
}

async function submit(passphrase: string, repeat = passphrase) {
  await type('setup-passphrase', passphrase);
  await type('setup-confirm', repeat);
  setupDialog()!
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { cancelable: true }));
  await flushPromises();
  // The set-up hashes the recovery key with WebCrypto, which flushPromises does not wait for
  await vi.waitFor(() => {
    expect(byId<HTMLButtonElement>('setup-submit')?.disabled ?? false).toBe(false);
  });
  await flushPromises();
}

describe('passphrase set-up from the locked banner', () => {
  const encryption = useEncryption();
  const wrappers: VueWrapper[] = [];

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    encryption.clearKeys();
    encryption.isSetUp.value = false;
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: false });
    vi.mocked(encryptionService.setup).mockResolvedValue({} as never);
    vi.mocked(encryptionService.getData).mockResolvedValue({
      keySalt: '',
      encryptedPrivateKey: '',
    } as never);
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockRejectedValue(
      new ApiError('KEY_SHARE_NOT_FOUND', 'none')
    );
  });

  afterEach(() => {
    useAuthStore().user = null;
    wrappers.splice(0).forEach((w) => w.unmount());
    document.body.innerHTML = '';
  });

  function mountWith(component: typeof WorkspaceLockedBanner) {
    wrappers.push(mount(component, { attachTo: document.body, global: { plugins: [i18n] } }));
    return wrappers.at(-1)!;
  }

  async function openDialog() {
    signIn();
    const wrapper = mountWith(WorkspaceLockedBanner);
    await useUnlockPrompt().autoPrompt();
    await flushPromises();
    byId('banner-setup')!.focus();
    await click('banner-setup');
    return wrapper;
  }

  it('offers "Set passphrase" and no Unlock, and opens a labelled dialog', async () => {
    await openDialog();

    expect(byId('banner-unlock')).toBeNull();
    expect(setupDialog()!.getAttribute('role')).toBe('dialog');
    for (const id of ['setup-passphrase', 'setup-confirm']) {
      const input = byId<HTMLInputElement>(id)!;
      expect(input.type).toBe('password');
      expect($(`label[for="${input.id}"]`)).not.toBeNull();
    }
    expect(document.activeElement).toBe(byId('setup-passphrase'));
    expect(setupDialog()!.textContent).toContain(messages.setupRule);
    await checkAccessibility({ element: setupDialog()! } as unknown as VueWrapper);
  });

  it.each([
    ['short', 'short', 'errorShort'],
    ['long enough', 'long enougH', 'errorMismatch'],
  ] as const)('refuses %s / %s with an inline error', async (first, second, key) => {
    await openDialog();
    await submit(first, second);

    expect($('[role="alert"]')!.textContent!.trim()).toBe(messages[key]);
    expect(encryptionService.setup).not.toHaveBeenCalled();
  });

  it('sets up once, shows the recovery key and waits for the confirmation', async () => {
    await openDialog();
    // Two submits at once
    void submit('correct horse');
    await submit('correct horse');

    expect(encryptionService.setup).toHaveBeenCalledTimes(1);
    expect(setupDialog()).toBeNull();
    expect(document.body.textContent).toContain('RECOVERY-KEY-1234');
    const confirm = byId<HTMLButtonElement>('confirm-recovery-key')!;
    expect(confirm.disabled).toBe(true);

    // Neither Escape nor a workspace switch loses the key
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
    useAuthStore().currentOrganizationId = null;
    await flushPromises();
    expect(document.body.textContent).toContain('RECOVERY-KEY-1234');
    useAuthStore().currentOrganizationId = 'org-1';
    await flushPromises();

    $<HTMLInputElement>('.recovery-modal input[type="checkbox"]')!.click();
    await flushPromises();
    await click('confirm-recovery-key');

    expect(document.body.textContent).not.toContain('RECOVERY-KEY-1234');
    expect(banner()!.textContent).toContain(messages.lockedBannerNoAccess);
    expect(document.activeElement).toBe(byId('banner-unlock'));
  });

  it('keeps the keyboard inside the recovery-key step', async () => {
    await openDialog();
    await submit('correct horse');

    const copy = byId('copy-recovery-key')!;
    expect(document.activeElement).toBe(copy);
    const box = $<HTMLInputElement>('.recovery-modal input[type="checkbox"]')!;
    // The disabled Continue button is not a stop, so the checkbox is the last one
    box.focus();
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(document.activeElement).toBe(copy);
    copy.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    expect(document.activeElement).toBe(box);
  });

  it('keeps the dialog and shows an error when the set-up fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(encryptionService.setup).mockRejectedValue(new Error('offline'));
    await openDialog();
    await submit('correct horse');

    expect(setupDialog()).not.toBeNull();
    expect($('[role="alert"]')!.textContent!.trim()).toBe(messages.errorSetup);
    expect(document.body.querySelector('.recovery-modal')).toBeNull();
    errorSpy.mockRestore();
  });

  it('does not replace keys that were set up elsewhere meanwhile', async () => {
    await openDialog();
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: true });
    await submit('correct horse');

    expect(encryptionService.setup).not.toHaveBeenCalled();
    expect($('[role="alert"]')!.textContent!.trim()).toBe(messages.errorAlreadySetUp);
  });

  it('closes on Escape and returns the focus to the button', async () => {
    await openDialog();
    setupDialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();

    expect(setupDialog()).toBeNull();
    expect(document.activeElement).toBe(byId('banner-setup'));
  });

  it('unlocks with no reload once an admin has granted access', async () => {
    signIn();
    encryption.isSetUp.value = true;
    encryption.privateKey.value = new Uint8Array(32);
    encryption.isUnlocked.value = true;
    mountWith(WorkspaceLockedBanner);
    mountWith(UnlockWorkspaceDialog);
    await flushPromises();
    expect(banner()!.textContent).toContain(messages.lockedBannerNoAccess);
    const before = viewEpoch.value;

    vi.mocked(encryptionService.getWorkspaceKeyShare).mockResolvedValue({
      sharedByPublicKey: '',
      nonce: '',
      encryptedKey: '',
    } as never);
    await click('banner-unlock');
    await type('unlock-passphrase', 'correct horse');
    $('.passphrase-modal')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushPromises();

    expect(banner()).toBeNull();
    expect(viewEpoch.value).toBe(before + 1);
  });
});
