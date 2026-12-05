/**
 * useUnlockPrompt — when to ask for the passphrase of a locked encrypted workspace
 *
 * Module-level state, held in memory only, and reset when the signed-in user
 * changes.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { computed, effectScope, ref, watch, type EffectScope } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useEncryption } from './useEncryption';
import { currentWorkspaceKey } from './useWorkspaceCipher';
import { viewEpoch } from './viewEpoch';

const open = ref(false);
const dismissedOrgIds = ref(new Set<string>());
// Workspaces whose dialog already opened by itself in this session
const promptedOrgIds = new Set<string>();
let openOrgId: string | null = null;
// Unlocked, but this member holds no key for the current workspace
const keyMissing = ref(false);
// The server told us whether this user has set a passphrase
const statusKnown = ref(false);
let statusRequest: Promise<void> | null = null;
let keyCheck = 0;

let boundStore: ReturnType<typeof useAuthStore> | null = null;
let scope: EffectScope | null = null;

function reset(): void {
  open.value = false;
  openOrgId = null;
  dismissedOrgIds.value.clear();
  promptedOrgIds.clear();
  keyMissing.value = false;
  statusKnown.value = false;
  statusRequest = null;
}

async function refreshKeyState(): Promise<void> {
  const check = ++keyCheck;
  keyMissing.value = false;
  if (!useEncryption().isUnlocked.value) return;
  const state = await currentWorkspaceKey();
  if (check === keyCheck) keyMissing.value = state.kind === 'locked';
}

function checkKey(): void {
  refreshKeyState().catch((error: unknown) => {
    console.error('Failed to check the workspace key:', error);
  });
}

/** Watch the session for as long as the app lives, not only while a layout is mounted. */
function bind(authStore: ReturnType<typeof useAuthStore>): void {
  if (boundStore === authStore) return;
  scope?.stop();
  boundStore = authStore;
  reset();
  scope = effectScope(true);
  scope.run(() => {
    watch(() => authStore.user?.id, reset, { flush: 'sync' });
    watch(
      [
        () => authStore.currentOrganizationId,
        () => authStore.currentOrganization?.isEncrypted,
        useEncryption().isUnlocked,
      ],
      checkKey,
      { immediate: true }
    );
  });
}

export function useUnlockPrompt() {
  const authStore = useAuthStore();
  const encryption = useEncryption();
  bind(authStore);

  const isLocked = computed(
    () =>
      !!authStore.currentOrganization?.isEncrypted &&
      (!encryption.isUnlocked.value || keyMissing.value)
  );
  /** True only once the server confirmed that no passphrase is set. */
  const needsSetup = computed(() => statusKnown.value && !encryption.isSetUp.value);

  /** Unlocked, but no owner or admin has shared the workspace key yet. */
  const noAccess = computed(() => isLocked.value && encryption.isUnlocked.value);

  /** Ask the server once per sign-in. A failure is reported and retried next time. */
  function loadStatus(userId: string): Promise<void> {
    statusRequest ??= encryption.checkStatus().then(
      () => {
        // The answer belongs to a user who has since signed out
        if (authStore.user?.id !== userId) encryption.isSetUp.value = false;
        else statusKnown.value = true;
      },
      (error: unknown) => {
        console.error('Failed to read the encryption status:', error);
        statusRequest = null;
      }
    );
    return statusRequest;
  }

  function show(orgId: string): void {
    openOrgId = orgId;
    open.value = true;
  }

  /** A dialog left open belongs to the workspace it was opened for. */
  function closeAfterSwitch(): void {
    if (open.value && openOrgId !== authStore.currentOrganizationId) open.value = false;
  }

  /** Open the dialog by itself, at most once per workspace per session. */
  async function autoPrompt(): Promise<void> {
    closeAfterSwitch();
    const userId = authStore.user?.id;
    const orgId = authStore.currentOrganizationId;
    if (!userId || !orgId) return;
    const stale = () =>
      authStore.user?.id !== userId ||
      authStore.currentOrganizationId !== orgId ||
      promptedOrgIds.has(orgId) ||
      dismissedOrgIds.value.has(orgId);

    // Read in every workspace: enabling encryption must know a passphrase exists
    await loadStatus(userId);
    if (stale() || !encryption.isSetUp.value) return;
    const state = await currentWorkspaceKey();
    if (stale() || state.kind !== 'locked') return;
    promptedOrgIds.add(orgId);
    show(orgId);
  }

  /**
   * Open the dialog because the user asked for it. This also works in a workspace
   * that is not encrypted: enabling encryption there needs unlocked keys.
   */
  function request(): void {
    const orgId = authStore.currentOrganizationId;
    if (authStore.user && orgId) show(orgId);
  }

  function dismiss(): void {
    if (openOrgId) dismissedOrgIds.value.add(openOrgId);
    open.value = false;
  }

  /** The workspace key is available: reload the current view with decrypted content. */
  function completeUnlock(): void {
    open.value = false;
    viewEpoch.value++;
    checkKey();
  }

  return {
    open,
    dismissedOrgIds,
    isLocked,
    needsSetup,
    noAccess,
    autoPrompt,
    request,
    dismiss,
    completeUnlock,
  };
}
