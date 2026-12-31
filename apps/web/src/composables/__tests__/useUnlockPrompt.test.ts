import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { signIn } from '@/test/unlock-fixtures';
import { useUnlockPrompt } from '../useUnlockPrompt';
import { useEncryption } from '../useEncryption';
import { viewEpoch } from '../viewEpoch';
import { encryptionService } from '@/services/encryption.service';

vi.mock('@/services/encryption.service', () => ({
  encryptionService: { getStatus: vi.fn(), getWorkspaceKeyShare: vi.fn() },
}));
vi.mock('@librediary/shared/crypto', () => ({
  openKeyShare: async () => new Uint8Array(32).fill(3),
}));

const share = { sharedByPublicKey: '', nonce: '', encryptedKey: '' } as never;

describe('useUnlockPrompt', () => {
  const encryption = useEncryption();

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    encryption.clearKeys();
    encryption.isSetUp.value = false;
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: true });
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockResolvedValue(share);
  });

  afterEach(() => {
    // Sign out so that the module state resets for the next test
    signIn([true]).user = null;
  });

  function unlockWith(unlocked = true) {
    encryption.privateKey.value = new Uint8Array(32);
    encryption.isUnlocked.value = unlocked;
  }

  it('opens for a locked encrypted workspace of a user with encryption set up', async () => {
    signIn();
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();

    expect(prompt.isLocked.value).toBe(true);
    expect(prompt.open.value).toBe(true);
  });

  it('does not open by itself for a workspace that is not encrypted', async () => {
    signIn([false]);
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();

    expect(prompt.isLocked.value).toBe(false);
    expect(prompt.open.value).toBe(false);
    // Read all the same, so that enabling encryption does not set a new passphrase
    expect(encryption.isSetUp.value).toBe(true);
  });

  it('opens there when the user asks, to enable encryption', () => {
    signIn([false]);
    const prompt = useUnlockPrompt();
    prompt.request();

    expect(prompt.open.value).toBe(true);
  });

  it('does not open for a signed-out visitor', async () => {
    signIn().user = null;
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    prompt.request();

    expect(prompt.open.value).toBe(false);
    expect(encryptionService.getStatus).not.toHaveBeenCalled();
  });

  it('does not open without encryption set up, and says so', async () => {
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: false });
    signIn();
    const prompt = useUnlockPrompt();
    expect(prompt.needsSetup.value).toBe(false);
    await prompt.autoPrompt();

    expect(prompt.open.value).toBe(false);
    expect(prompt.needsSetup.value).toBe(true);
    expect(prompt.isLocked.value).toBe(true);
  });

  it('reports a failed status read, does not claim "no setup", and retries', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(encryptionService.getStatus).mockRejectedValueOnce(new Error('offline'));
    signIn();
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();

    expect(errorSpy).toHaveBeenCalled();
    expect(prompt.open.value).toBe(false);
    expect(prompt.needsSetup.value).toBe(false);

    await prompt.autoPrompt();
    expect(prompt.open.value).toBe(true);
    errorSpy.mockRestore();
  });

  it('reads the status once per sign-in', async () => {
    signIn([true, true]);
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    await prompt.autoPrompt();

    expect(encryptionService.getStatus).toHaveBeenCalledTimes(1);
  });

  it('after "Not now" opens again only on request', async () => {
    const auth = signIn([true, true]);
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    prompt.dismiss();

    expect(prompt.open.value).toBe(false);
    expect(prompt.dismissedOrgIds.value.has('org-1')).toBe(true);

    auth.currentOrganizationId = 'org-2';
    await prompt.autoPrompt();
    expect(prompt.open.value).toBe(true);
    prompt.dismiss();

    auth.currentOrganizationId = 'org-1';
    await prompt.autoPrompt();
    expect(prompt.open.value).toBe(false);

    prompt.request();
    expect(prompt.open.value).toBe(true);
  });

  it('closes when the user switches to a workspace that is not encrypted', async () => {
    const auth = signIn([true, false]);
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();

    auth.currentOrganizationId = 'org-2';
    await prompt.autoPrompt();

    expect(prompt.open.value).toBe(false);
  });

  /** Hold the status read until the returned function is called. */
  function holdStatus(): () => void {
    let release!: () => void;
    vi.mocked(encryptionService.getStatus).mockReturnValue(
      new Promise((resolve) => (release = () => resolve({ isSetUp: true })))
    );
    return () => release();
  }

  it('does not open for a workspace the user left while the status was read', async () => {
    const release = holdStatus();
    const auth = signIn([true, true]);
    const prompt = useUnlockPrompt();
    const pending = prompt.autoPrompt();
    auth.currentOrganizationId = 'org-2';
    release();
    await pending;

    expect(prompt.open.value).toBe(false);
  });

  it('drops a status that arrives after sign-out', async () => {
    const release = holdStatus();
    const auth = signIn();
    const prompt = useUnlockPrompt();
    const pending = prompt.autoPrompt();
    auth.user = null;
    release();
    await pending;

    expect(encryption.isSetUp.value).toBe(false);
    expect(prompt.open.value).toBe(false);
  });

  it('ignores a key check that a workspace switch overtook', async () => {
    let refuse!: (reason: Error) => void;
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockImplementation((orgId) =>
      orgId === 'org-1'
        ? new Promise((_resolve, reject) => (refuse = reject))
        : Promise.resolve(share)
    );
    const auth = signIn([true, true]);
    unlockWith();
    const prompt = useUnlockPrompt();
    await flushPromises();

    auth.currentOrganizationId = 'org-2';
    await flushPromises();
    refuse(new Error('none'));
    await flushPromises();

    expect(prompt.isLocked.value).toBe(false);
  });

  it('does not open when the workspace is already unlocked', async () => {
    signIn();
    unlockWith();
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    await flushPromises();

    expect(prompt.open.value).toBe(false);
    expect(prompt.isLocked.value).toBe(false);
  });

  it('stays locked when unlocked without a key share', async () => {
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockRejectedValue(new Error('none'));
    signIn();
    unlockWith();
    const prompt = useUnlockPrompt();
    await flushPromises();

    expect(prompt.isLocked.value).toBe(true);
  });

  it('on completion closes and asks for a remount', async () => {
    signIn();
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    const before = viewEpoch.value;

    unlockWith();
    prompt.completeUnlock();
    await flushPromises();

    expect(prompt.open.value).toBe(false);
    expect(viewEpoch.value).toBe(before + 1);
    expect(prompt.isLocked.value).toBe(false);
  });

  it('resets on sign-out, so a second user is asked again', async () => {
    const auth = signIn();
    const prompt = useUnlockPrompt();
    await prompt.autoPrompt();
    prompt.dismiss();
    prompt.request();

    auth.user = null;
    expect(prompt.open.value).toBe(false);
    expect(prompt.dismissedOrgIds.value.size).toBe(0);

    signIn([true], 'user-2');
    await prompt.autoPrompt();
    expect(prompt.open.value).toBe(true);
    expect(encryptionService.getStatus).toHaveBeenCalledTimes(2);
  });
});
