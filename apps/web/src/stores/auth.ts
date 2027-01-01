import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { User, Organization, OrgRole } from '@librediary/shared';
import { authService, organizationsService, type OrgMembership } from '@/services';
import { clearWsTokenCache } from '@/composables/useCollaboration';
import { wipeLocalData } from '@/services/local-wipe';
import { openPageWork } from '@/services/open-page-work';
import { useEncryption } from '@/composables/useEncryption';
import { keyHolder, setKeyHolder } from '@/composables/keyHolder';
import { ApiError } from '@/services/api';
import { retryDelayMs } from '@/services/retry-backoff';

/**
 * Whether the server says that the session is not valid. Any other error (429, 5xx, no
 * network) tells nothing about the session.
 */
function isSessionInvalid(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export const useAuthStore = defineStore('auth', () => {
  // State
  const user = ref<User | null>(null);
  const organizations = ref<Organization[]>([]);
  const memberships = ref<OrgMembership[]>([]);
  const currentOrganizationId = ref<string | null>(localStorage.getItem('currentOrganizationId'));
  /** The largest sealed entry that the server takes, in bytes. Null: the server did not say. */
  const entryMaxBytes = ref<number | null>(null);
  const loading = ref(false);
  /** The server said who is signed in, or that nobody is. False: the session is unknown. */
  const initialized = ref(false);
  /** A page waits for the answer about the session, and the last check had none. */
  const waitingForSession = ref(false);

  // Getters
  const isAuthenticated = computed(() => !!user.value);
  const currentOrganization = computed(() =>
    organizations.value.find((org) => org.id === currentOrganizationId.value)
  );
  const currentMembership = computed(() =>
    memberships.value.find((m) => m.organizationId === currentOrganizationId.value)
  );
  const currentUserRole = computed<OrgRole | null>(() => currentMembership.value?.role ?? null);
  const isSuperAdmin = computed(() => user.value?.isSuperAdmin ?? false);
  const isEmailVerified = computed(() => user.value?.emailVerified ?? false);
  const isOnboardingCompleted = computed(() => !!user.value?.onboardingCompletedAt);

  // Helper to get role for any organization
  function getRoleForOrg(orgId: string): OrgRole | null {
    return memberships.value.find((m) => m.organizationId === orgId)?.role ?? null;
  }

  /** Sign a user in. Another user never inherits the keys in memory. */
  function adoptUser(next: User) {
    const holder = keyHolder();
    if (holder && next.id !== holder) {
      const encryption = useEncryption();
      encryption.clearKeys();
      encryption.isSetUp.value = false;
    }
    setKeyHolder(next.id);
    user.value = next;
    initialized.value = true;
  }

  // Actions
  function setUser(newUser: User | null) {
    if (newUser) adoptUser(newUser);
    else user.value = null;
  }

  function adoptLimit(bytes: unknown) {
    entryMaxBytes.value =
      typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
  }

  function setOrganizations(orgs: Organization[], membershipList?: OrgMembership[]) {
    organizations.value = orgs;
    if (membershipList) {
      memberships.value = membershipList;
    }
    // Auto-select first org if none selected or current org no longer exists
    if (orgs.length > 0) {
      const currentExists = orgs.some((org) => org.id === currentOrganizationId.value);
      if (!currentOrganizationId.value || !currentExists) {
        setCurrentOrganization(orgs[0]!.id);
      }
    }
  }

  /**
   * The server refused readable content: the workspace is encrypted, and this tab did not know.
   * That holds from now on, also when the reload fails or gives an old cached answer.
   */
  async function learnEncrypted(orgId: string): Promise<void> {
    const merge = (fields: Partial<Organization>) => {
      organizations.value = organizations.value.map((org) =>
        org.id === orgId ? { ...org, ...fields, isEncrypted: true, hasFileKeys: true } : org
      );
    };
    merge({});
    try {
      merge((await organizationsService.getOrganization(orgId)).organization);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      console.warn('Failed to reload the workspace:', error);
    }
  }

  function setCurrentOrganization(orgId: string) {
    currentOrganizationId.value = orgId;
    localStorage.setItem('currentOrganizationId', orgId);
  }

  /**
   * Ask the server who is signed in. Returns the error when the answer does not tell:
   * the state then stays as it is.
   */
  async function readSession(): Promise<unknown> {
    try {
      const data = await authService.getCurrentUser();
      adoptUser(data.user);
      adoptLimit(data.e2eeEntryMaxBytes);
      setOrganizations(data.organizations, data.memberships);
      return null;
    } catch (error) {
      if (!isSessionInvalid(error)) {
        console.warn('The session could not be checked:', error);
        return error;
      }
      user.value = null;
      organizations.value = [];
      memberships.value = [];
      initialized.value = true;
      return null;
    }
  }

  let sessionCheck: Promise<unknown> | null = null;

  /**
   * Check the current session once; calls at the same time share one check. With no clear
   * answer `initialized` stays false and nobody counts as signed in. Returns the error of
   * such a check.
   */
  function initialize(): Promise<unknown> {
    if (initialized.value) return Promise.resolve(null);
    if (!sessionCheck) {
      loading.value = true;
      sessionCheck = readSession().finally(() => {
        loading.value = false;
        sessionCheck = null;
      });
    }
    return sessionCheck;
  }

  let sessionWait: Promise<void> | null = null;
  let wakeSessionWait: (() => void) | null = null;

  /** Wait, or until checkSessionNow() or the network comes back. */
  async function pauseSessionCheck(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      wakeSessionWait = resolve;
      timer = setTimeout(resolve, ms);
      window.addEventListener('online', checkSessionNow);
    });
    clearTimeout(timer);
    window.removeEventListener('online', checkSessionNow);
    wakeSessionWait = null;
  }

  async function checkUntilKnown(): Promise<void> {
    for (let tries = 0; ; tries++) {
      const error = await initialize();
      if (initialized.value) break;
      waitingForSession.value = true;
      await pauseSessionCheck(retryDelayMs(error, tries));
    }
    waitingForSession.value = false;
  }

  /** Resolves when the server has said whether somebody is signed in; checks until then. */
  function ensureSession(): Promise<void> {
    sessionWait ??= checkUntilKnown().finally(() => {
      sessionWait = null;
    });
    return sessionWait;
  }

  /** End the wait of ensureSession() and check again at once. */
  function checkSessionNow(): void {
    wakeSessionWait?.();
  }

  /**
   * Login with email and password
   */
  async function login(email: string, password: string): Promise<void> {
    loading.value = true;
    try {
      const data = await authService.login({ email, password });
      adoptUser(data.user);
      adoptLimit(data.e2eeEntryMaxBytes);
      setOrganizations(data.organizations, data.memberships);
    } finally {
      loading.value = false;
    }
  }

  /**
   * Register with invite token
   */
  async function register(
    email: string,
    password: string,
    inviteToken: string,
    name?: string
  ): Promise<void> {
    loading.value = true;
    try {
      const data = await authService.register({ email, password, inviteToken, name });
      adoptUser(data.user);
      adoptLimit(data.e2eeEntryMaxBytes);
      setOrganizations(data.organizations, data.memberships);
    } finally {
      loading.value = false;
    }
  }

  /**
   * Accept an invite for the current authenticated user
   */
  async function acceptInvite(inviteToken: string): Promise<void> {
    loading.value = true;
    try {
      const data = await authService.acceptInvite(inviteToken);
      adoptLimit(data.e2eeEntryMaxBytes);
      setOrganizations(data.organizations, data.memberships);
    } finally {
      loading.value = false;
    }
  }

  /**
   * Logout and clear state
   */
  async function logout(): Promise<void> {
    loading.value = true;
    const userId = user.value?.id;
    try {
      // While the session still counts: after it, the server takes no edit
      if (openPageWork.any()) await openPageWork.finish();
      await authService.logout();
    } catch {
      // Ignore logout errors
    } finally {
      user.value = null;
      organizations.value = [];
      memberships.value = [];
      currentOrganizationId.value = null;
      localStorage.removeItem('currentOrganizationId');
      clearWsTokenCache();
      // The next person on this tab must not inherit the keys. No await between
      // this and the wipe, so that no local write runs under a zeroed key.
      const encryption = useEncryption();
      encryption.clearKeys();
      encryption.isSetUp.value = false;
      // Remove offline data (IndexedDB, SW caches, offline queue). A failure
      // must not keep the user signed in, so report it and go on.
      try {
        await wipeLocalData(userId);
      } catch (error) {
        console.error('Failed to wipe local data on logout:', error);
      }
      loading.value = false;
    }
  }

  /**
   * The server no longer accepts the session. Clear the signed-in state so
   * the user can sign in again, but keep the local offline data: unsynced
   * offline edits sync after the next sign-in. Use logout() to sign out.
   */
  function expireSession(): void {
    user.value = null;
    organizations.value = [];
    memberships.value = [];
    clearWsTokenCache();
  }

  /**
   * Verify email with token
   */
  async function verifyEmail(token: string): Promise<void> {
    await authService.verifyEmail(token);
    if (user.value) {
      user.value = { ...user.value, emailVerified: true };
    }
  }

  /**
   * Resend verification email
   */
  async function resendVerificationEmail(): Promise<void> {
    await authService.resendVerificationEmail();
  }

  /**
   * Mark onboarding as completed
   */
  async function completeOnboarding(): Promise<void> {
    const data = await authService.completeOnboarding();
    if (user.value) {
      user.value = { ...user.value, onboardingCompletedAt: data.user.onboardingCompletedAt };
    }
  }

  /** Refresh user data. A check with no clear answer keeps the data that is shown. */
  async function refreshUser(): Promise<void> {
    await readSession();
  }

  return {
    // State
    user,
    organizations,
    memberships,
    currentOrganizationId,
    entryMaxBytes,
    loading,
    initialized,
    waitingForSession,
    // Getters
    isAuthenticated,
    currentOrganization,
    currentMembership,
    currentUserRole,
    isSuperAdmin,
    isEmailVerified,
    isOnboardingCompleted,
    // Actions
    setUser,
    setOrganizations,
    learnEncrypted,
    setCurrentOrganization,
    getRoleForOrg,
    initialize,
    ensureSession,
    checkSessionNow,
    login,
    register,
    acceptInvite,
    logout,
    expireSession,
    verifyEmail,
    resendVerificationEmail,
    completeOnboarding,
    refreshUser,
  };
});
