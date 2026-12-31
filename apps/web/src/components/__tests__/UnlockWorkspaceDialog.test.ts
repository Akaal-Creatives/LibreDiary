import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { nextTick } from 'vue';
import { signIn } from '@/test/unlock-fixtures';
import { checkAccessibility } from '@/test/a11y-helpers';
import { i18n } from '@/i18n';
import UnlockWorkspaceDialog from '../UnlockWorkspaceDialog.vue';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { useEncryption } from '@/composables/useEncryption';
import { useToast } from '@/composables/useToast';
import { useAuthStore } from '@/stores/auth';
import { usePagesStore } from '@/stores/pages';
import { ApiError } from '@/services/api';
import { updateRequired } from '@/services/client-version';
import { startKeyUpgrade } from '@/composables/keyUpgrade';
import { encryptionService } from '@/services/encryption.service';
import { pagesService } from '@/services/pages.service';

vi.mock('@/services/encryption.service', () => ({
  encryptionService: { getStatus: vi.fn(), getData: vi.fn(), getWorkspaceKeyShare: vi.fn() },
}));
vi.mock('@/services/pages.service', () => ({ pagesService: { updatePage: vi.fn() } }));
vi.mock('@/services/auth.service', () => ({ authService: { logout: vi.fn() } }));
vi.mock('@/composables/keyUpgrade', () => ({ startKeyUpgrade: vi.fn() }));
vi.mock('@/services/local-wipe', () => ({ wipeLocalData: vi.fn() }));
vi.mock('@librediary/shared/crypto', () => ({
  deriveKeyFromPassphraseWithSalt: async () => new Uint8Array(32).fill(1),
  unwrapKey: async () => {
    if (!passphraseIsRight) throw new Error('wrong key');
    return new Uint8Array(32).fill(2);
  },
  openKeyShare: async () => {
    if (!shareOpens) throw new Error('damaged');
    return new Uint8Array(32).fill(3);
  },
  encrypt: async () => ({}),
  serialise: () => new TextEncoder().encode('CIPHER'),
}));

let passphraseIsRight = true;
let shareOpens = true;

const messages = i18n.global.messages.value['en-GB'].encryption;

const $ = <T extends Element = HTMLElement>(selector: string) =>
  document.body.querySelector<T>(selector);
const dialog = () => $('[role="dialog"]');
const field = () => $<HTMLInputElement>('[data-testid="unlock-passphrase"]')!;
const errorText = () => $('[role="alert"]')?.textContent?.trim();
const click = (id: string) => $<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();

async function submit(passphrase: string) {
  field().value = passphrase;
  field().dispatchEvent(new Event('input'));
  $('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await flushPromises();
}

describe('UnlockWorkspaceDialog', () => {
  const encryption = useEncryption();
  const toast = useToast();
  let wrapper: VueWrapper;
  let opener: HTMLButtonElement;

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    encryption.clearKeys();
    encryption.isSetUp.value = false;
    passphraseIsRight = true;
    shareOpens = true;
    updateRequired.value = false;
    for (const t of [...toast.toasts.value]) toast.removeToast(t.id);
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: true });
    vi.mocked(encryptionService.getData).mockResolvedValue({
      keySalt: '',
      encryptedPrivateKey: '',
    } as never);
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockResolvedValue({
      sharedByPublicKey: '',
      nonce: '',
      encryptedKey: '',
    } as never);
    signIn();
    opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    wrapper = mount(UnlockWorkspaceDialog, {
      attachTo: document.body,
      global: { plugins: [i18n] },
    });
  });

  afterEach(() => {
    useAuthStore().user = null;
    wrapper.unmount();
    document.body.innerHTML = '';
  });

  async function openDialog() {
    useUnlockPrompt().request();
    await flushPromises();
  }

  it('is a labelled modal dialog with the focus in the passphrase field', async () => {
    expect(dialog()).toBeNull();
    await openDialog();

    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    const titleId = dialog()!.getAttribute('aria-labelledby')!;
    expect(document.getElementById(titleId)!.textContent).toBe(messages.unlockTitle);
    expect($(`label[for="${field().id}"]`)!.textContent!.trim()).toBe(messages.passphraseLabel);
    expect(field().type).toBe('password');
    expect(field().getAttribute('autocomplete')).toBe('off');
    expect(document.activeElement).toBe(field());
  });

  it('shows and hides the passphrase', async () => {
    await openDialog();
    const toggle = $('[data-testid="unlock-toggle"]')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe(messages.showPassphrase);

    click('unlock-toggle');
    await nextTick();

    expect(field().type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe(messages.hidePassphrase);
  });

  async function expectError(text: string) {
    expect(errorText()).toBe(text);
    expect(field().getAttribute('aria-describedby')).toBe($('[role="alert"]')!.id);
    expect(dialog()).not.toBeNull();
    expect(encryption.isUnlocked.value).toBe(false);
    expect(encryption.masterKey.value).toBeNull();
    expect(document.activeElement).toBe(field());
  }

  it('refuses an empty passphrase without a call', async () => {
    await openDialog();
    await submit('');

    expect(encryptionService.getData).not.toHaveBeenCalled();
    await expectError(messages.errorEmpty);
  });

  it('reports a wrong passphrase and clears the field', async () => {
    passphraseIsRight = false;
    await openDialog();
    await submit('nope');

    await expectError(messages.errorWrong);
    expect(field().value).toBe('');
  });

  it('reports that unlocking needs a network connection', async () => {
    vi.mocked(encryptionService.getData).mockRejectedValue(new ApiError('NETWORK_ERROR', 'x'));
    await openDialog();
    await submit('secret');

    await expectError(messages.errorNetwork);
  });

  it('reports any other server error and logs it', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new ApiError('INTERNAL', 'x');
    vi.mocked(encryptionService.getData).mockRejectedValue(failure);
    await openDialog();
    await submit('secret');

    await expectError(messages.errorFailed);
    expect(errorSpy).toHaveBeenCalledWith('Failed to unlock the workspace:', failure);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret');
    errorSpy.mockRestore();
  });

  it('starts the key upgrade after an unlock, and does not wait for it', async () => {
    const release = new Promise<void>(() => undefined);
    vi.mocked(startKeyUpgrade).mockReturnValue(release as never);
    useUnlockPrompt().request();
    await nextTick();
    await submit('right');
    expect(startKeyUpgrade).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('starts no key upgrade with a wrong passphrase', async () => {
    passphraseIsRight = false;
    useUnlockPrompt().request();
    await nextTick();
    await submit('wrong');
    expect(startKeyUpgrade).not.toHaveBeenCalled();
  });

  it('never says "no access" when the key share does not open', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    shareOpens = false;
    useUnlockPrompt().request();
    await nextTick();
    await submit('right');
    expect(toast.toasts.value.map((t) => t.message)).toEqual([messages.errorKeyShare]);
    expect(useUnlockPrompt().noAccess.value).toBe(false);
    expect(useUnlockPrompt().keyFailed.value).toBe(true);
  });

  it('never says "no access" when the key share cannot be read', async () => {
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockRejectedValue(
      new ApiError('NETWORK_ERROR', 'x')
    );
    useUnlockPrompt().request();
    await nextTick();
    await submit('right');
    expect(toast.toasts.value.map((t) => t.message)).toEqual([messages.errorFailed]);
    expect(useUnlockPrompt().noAccess.value).toBe(false);
  });

  it('makes room for the update notice when this app is too old', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(encryptionService.getData).mockImplementation(async () => {
      updateRequired.value = true;
      throw new ApiError('CLIENT_TOO_OLD', 'x');
    });
    useUnlockPrompt().request();
    await nextTick();
    await submit('right');
    expect(dialog()).toBeNull();
  });

  it('closes with a message when the user has no key share yet', async () => {
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockRejectedValue(
      new ApiError('KEY_SHARE_NOT_FOUND', 'none')
    );
    await openDialog();
    await submit('secret');

    expect(dialog()).toBeNull();
    expect(toast.toasts.value.map((t) => t.message)).toEqual([messages.errorNoAccess]);
    expect(useUnlockPrompt().isLocked.value).toBe(true);
    expect(useUnlockPrompt().dismissedOrgIds.value.has('org-1')).toBe(true);
  });

  it('disables the form and ignores Escape while unlocking', async () => {
    let release!: (value: never) => void;
    vi.mocked(encryptionService.getData).mockReturnValue(
      new Promise((resolve) => (release = resolve))
    );
    await openDialog();
    await submit('secret');

    const submitButton = $<HTMLButtonElement>('[data-testid="unlock-submit"]')!;
    expect(submitButton.disabled).toBe(true);
    expect(submitButton.textContent!.trim()).toBe(messages.unlocking);
    expect(field().readOnly).toBe(true);
    expect($<HTMLButtonElement>('[data-testid="unlock-not-now"]')!.disabled).toBe(true);
    field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    $('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushPromises();
    expect(dialog()).not.toBeNull();
    expect(encryptionService.getData).toHaveBeenCalledTimes(1);

    release({ keySalt: '', encryptedPrivateKey: '' } as never);
    await flushPromises();
    expect(dialog()).toBeNull();
  });

  it('drops the keys when the session ends while unlocking', async () => {
    let release!: (value: never) => void;
    vi.mocked(encryptionService.getData).mockReturnValue(
      new Promise((resolve) => (release = resolve))
    );
    await openDialog();
    await submit('secret');

    useAuthStore().expireSession();
    release({ keySalt: '', encryptedPrivateKey: '' } as never);
    await flushPromises();

    expect(encryption.isUnlocked.value).toBe(false);
    expect(encryption.masterKey.value).toBeNull();
    expect(encryption.isSetUp.value).toBe(false);
  });

  it('unlocks from a workspace that is not encrypted without a key check', async () => {
    signIn([false]);
    await openDialog();
    await submit('secret');

    expect(dialog()).toBeNull();
    expect(encryption.isUnlocked.value).toBe(true);
    expect(encryptionService.getWorkspaceKeyShare).not.toHaveBeenCalled();
    expect(toast.toasts.value).toEqual([]);
  });

  it('closes on success and keeps no passphrase', async () => {
    await openDialog();
    await submit('secret');

    expect(dialog()).toBeNull();
    expect(encryption.isUnlocked.value).toBe(true);
    useUnlockPrompt().request();
    await flushPromises();
    expect(field().value).toBe('');
  });

  it.each([
    ['"Not now"', () => click('unlock-not-now')],
    [
      'Escape',
      () => field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    ],
  ])('%s closes it, forgets the input and returns the focus', async (_name, leave) => {
    await openDialog();
    field().value = 'half typed';
    field().dispatchEvent(new Event('input'));
    leave();
    await flushPromises();

    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
    await openDialog();
    expect(field().value).toBe('');
  });

  it('returns the focus to an opener that was hidden while the dialog was open', async () => {
    // A hidden element (the banner button) refuses the focus until the next render
    const focus = opener.focus.bind(opener);
    let calls = 0;
    opener.focus = () => {
      if (calls++ > 0) focus();
    };
    await openDialog();
    click('unlock-not-now');
    await flushPromises();

    expect(document.activeElement).toBe(opener);
  });

  it('takes the focus when it is mounted already open', async () => {
    await openDialog();
    wrapper.unmount();
    opener.focus();
    wrapper = mount(UnlockWorkspaceDialog, {
      attachTo: document.body,
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(document.activeElement).toBe(field());
  });

  it('says nothing about a workspace the user left while the key was fetched', async () => {
    let refuse!: (reason: Error) => void;
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockImplementation((orgId) =>
      orgId === 'org-1'
        ? new Promise((_resolve, reject) => (refuse = reject))
        : Promise.reject(new Error('none'))
    );
    const auth = signIn([true, true]);
    await openDialog();
    await submit('secret');

    auth.currentOrganizationId = 'org-2';
    refuse(new Error('none'));
    await flushPromises();

    expect(toast.toasts.value).toEqual([]);
    expect(useUnlockPrompt().dismissedOrgIds.value.size).toBe(0);
  });

  it('keeps the focus inside', async () => {
    await openDialog();
    const inside = [...dialog()!.querySelectorAll<HTMLElement>('button, input')];
    const last = inside.at(-1)!;
    last.focus();
    last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));

    expect(inside).toContain(document.activeElement);
    expect(document.activeElement).toBe(inside[0]);
  });

  it('hands over to the recovery flow', async () => {
    await openDialog();
    click('unlock-forgot');
    await flushPromises();

    expect(wrapper.emitted('forgot')).toHaveLength(1);
  });

  it('has no axe violation when open, with and without an error', async () => {
    await openDialog();
    const target = () => ({ element: dialog()! }) as unknown as VueWrapper;
    await checkAccessibility(target());
    await submit('');
    await checkAccessibility(target());
  });

  it('sends ciphertext after unlocking where it refused before', async () => {
    vi.mocked(pagesService.updatePage).mockResolvedValue({
      page: { id: 'page-1', htmlContent: null } as never,
    });
    const pages = usePagesStore();
    await expect(pages.updatePageData('page-1', { htmlContent: '<p>x</p>' })).rejects.toThrow(
      'locked'
    );
    expect(pagesService.updatePage).not.toHaveBeenCalled();

    await openDialog();
    await submit('secret');
    await pages.updatePageData('page-1', { htmlContent: '<p>x</p>' });

    expect(pagesService.updatePage).toHaveBeenCalledWith('org-1', 'page-1', {
      htmlContent: btoa('CIPHER'),
    });
  });

  it('is reset by logout, and the next user on the tab is asked again', async () => {
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    await flushPromises();
    click('unlock-not-now');
    prompt.request();

    await useAuthStore().logout();
    await flushPromises();
    expect(dialog()).toBeNull();
    expect(prompt.dismissedOrgIds.value.size).toBe(0);

    signIn([true], 'user-2');
    await prompt.autoPrompt();
    await flushPromises();
    expect(dialog()).not.toBeNull();
  });
});
