import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { User, Organization, OrgRole } from '@librediary/shared';
import { ApiError, authService, organizationsService, type OrgMembership } from '@/services';
import { clearWsTokenCache } from '@/composables/useCollaboration';
import { wipeLocalData } from '@/services/local-wipe';
import { useEncryption } from '@/composables/useEncryption';

export const useAuthStore = defineStore('auth', () => {
  // State
  const user = ref<User | null>(null);
  const organizations = ref<Organization[]>([]);
  const memberships = ref<OrgMembership[]>([]);
  const currentOrganizationId = ref<string | null>(localStorage.getItem('currentOrganizationId'));
  const loading = ref(false);
  const initialized = ref(false);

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

  // Whose E2EE keys may be in memory. It outlives expireSession().
  let keyHolderId: string | null = null;

  /** Sign a user in. Another user never inherits the keys in memory. */
  function adoptUser(next: User) {
    if (keyHolderId && next.id !== keyHolderId) {
      const encryption = useEncryption();
      encryption.clearKeys();
      encryption.isSetUp.value = false;
    }
    keyHolderId = next.id;
    user.value = next;
  }

  // Actions
  function setUser(newUser: User | null) {
    if (newUser) adoptUser(newUser);
    else user.value = null;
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
   * Initialize auth state by checking current session
   */
  async function initialize(): Promise<void> {
    if (initialized.value) return;

    loading.value = true;
    try {
      const data = await authService.getCurrentUser();
      adoptUser(data.user);
      setOrganizations(data.organizations, data.memberships);
    } catch {
      // Not authenticated or session expired
      user.value = null;
      organizations.value = [];
      memberships.value = [];
    } finally {
      loading.value = false;
      initialized.value = true;
    }
  }

  /**
   * Login with email and password
   */
  async function login(email: string, password: string): Promise<void> {
    loading.value = true;
    try {
      const data = await authService.login({ email, password });
      adoptUser(data.user);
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

  /**
   * Refresh user data
   */
  async function refreshUser(): Promise<void> {
    try {
      const data = await authService.getCurrentUser();
      adoptUser(data.user);
      setOrganizations(data.organizations, data.memberships);
    } catch {
      // Session may have expired
      user.value = null;
      organizations.value = [];
      memberships.value = [];
    }
  }

  return {
    // State
    user,
    organizations,
    memberships,
    currentOrganizationId,
    loading,
    initialized,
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
