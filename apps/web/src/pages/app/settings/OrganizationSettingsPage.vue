<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores';
import { useOrganizationsStore } from '@/stores/organizations';
import { ApiError } from '@/services';
import { formatRefusal } from '@/services/format-refusal';
import { uploadWorkspaceFile } from '@/services/secure-files';
import { useToast } from '@/composables/useToast';
import { resolveUploadUrl } from '@/utils/uploadUrl';
import { avatarStyle } from '@/utils/avatarStyle';
import { useEncryption } from '@/composables/useEncryption';
import { i18n } from '@/i18n';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { startKeyUpgrade } from '@/composables/keyUpgrade';
import { enableWithNewKey } from '@/composables/keySharing';
import { encryptionService } from '@/services/encryption.service';
import KeyShareCount from '@/components/KeyShareCount.vue';
import SetupPassphraseDialog from '@/components/SetupPassphraseDialog.vue';
import EncryptionRecoveryModal from '@/components/EncryptionRecoveryModal.vue';

/** Longer than other toasts: it is a sentence with something to do */
const CLASSICAL_NOTE_MS = 12_000;

const router = useRouter();
const authStore = useAuthStore();
const orgsStore = useOrganizationsStore();
const toast = useToast();
const encryption = useEncryption();

const loading = ref(true);
const saving = ref(false);
const error = ref<string | null>(null);
const success = ref<string | null>(null);

// Logo upload
const logoUploading = ref(false);
const logoProgress = ref(0);
const logoFileInputRef = ref<HTMLInputElement | null>(null);

// Form data
const form = ref({
  name: '',
  slug: '',
  allowedDomains: '', // Comma-separated domains for simple UI
  aiEnabled: true,
});

const hostPrefix = computed(() => `${window.location.host}/`);
const currentOrg = computed(() => authStore.currentOrganization);
const isOrgEncrypted = computed(() => currentOrg.value?.isEncrypted ?? false);
const isInGracePeriod = computed(() => !!currentOrg.value?.encryptionDisabledAt);
const gracePeriodDaysRemaining = computed(() => {
  if (!currentOrg.value?.encryptionDisabledAt) return 0;
  const disabledAt = new Date(currentOrg.value.encryptionDisabledAt);
  const purgeAt = new Date(disabledAt.getTime() + 7 * 24 * 60 * 60 * 1000);
  const remaining = Math.ceil((purgeAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
  return Math.max(0, remaining);
});

// E2EE state
const showEncryptConfirm = ref(false);
const encryptionEnabling = ref(false);
const encryptionDisabling = ref(false);
const showOtpModal = ref(false);
const otpAction = ref<'enable' | 'disable'>('enable');
const otpCode = ref('');
const otpVerifying = ref(false);
const otpError = ref<string | null>(null);
const otpVerified = ref(false);

// Passphrase set-up and recovery
const showSetupDialog = ref(false);
let setupOrgId: string | null = null;
const showRecoveryModal = ref(false);

/**
 * isSetUp is false after a reload until the server answers. Setting up a second
 * passphrase would replace the keys, so ask first. False: do not go on.
 */
async function readEncryptionStatus(orgId: string): Promise<boolean> {
  if (encryption.isSetUp.value) return true;
  try {
    encryptionEnabling.value = true;
    await encryption.checkStatus();
  } catch (error) {
    console.error('Failed to read the encryption status:', error);
    toast.error(i18n.global.t('encryption.errorStatus'));
    return false;
  } finally {
    encryptionEnabling.value = false;
  }
  return authStore.currentOrganizationId === orgId;
}

async function handleEnableEncryption() {
  const orgId = authStore.currentOrganizationId;
  if (!orgId) return;

  if (!(await readEncryptionStatus(orgId))) return;

  if (!encryption.isSetUp.value) {
    setupOrgId = orgId;
    showSetupDialog.value = true;
    return;
  }

  if (!encryption.isUnlocked.value) {
    useUnlockPrompt().request();
    return;
  }

  showEncryptConfirm.value = true;
}

function handleSetupDone() {
  showSetupDialog.value = false;
  // Not for a workspace the user has since switched to
  if (authStore.currentOrganizationId === setupOrgId) showEncryptConfirm.value = true;
}

async function confirmEnableEncryption() {
  if (!authStore.currentOrganizationId || !currentOrg.value) return;

  encryptionEnabling.value = true;
  try {
    // Check if workspace has data — may require OTP verification
    const result = await encryptionService.requestEnableEncryption(
      authStore.currentOrganizationId,
      currentOrg.value.name
    );

    if (result.requiresVerification) {
      // Close confirm modal, open OTP modal
      showEncryptConfirm.value = false;
      otpAction.value = 'enable';
      otpCode.value = '';
      otpError.value = null;
      otpVerified.value = false;
      showOtpModal.value = true;
      encryptionEnabling.value = false;
      return;
    }

    // No verification needed — proceed directly
    await performEnableEncryption();
  } catch (err) {
    if (err instanceof ApiError) {
      toast.error(err.message);
    } else {
      toast.error('Failed to enable encryption.');
    }
    encryptionEnabling.value = false;
  }
}

async function handleVerifyOtp() {
  if (!authStore.currentOrganizationId) return;

  otpVerifying.value = true;
  otpError.value = null;
  try {
    if (otpAction.value === 'enable') {
      await encryptionService.verifyEnableEncryption(
        authStore.currentOrganizationId,
        otpCode.value
      );
      otpVerified.value = true;
      showOtpModal.value = false;
      // Proceed with enabling encryption
      encryptionEnabling.value = true;
      await performEnableEncryption();
    } else {
      await encryptionService.verifyDisableEncryption(
        authStore.currentOrganizationId,
        otpCode.value
      );
      otpVerified.value = true;
      showOtpModal.value = false;
      // Proceed with disabling encryption
      await performDisableEncryption();
    }
  } catch (err) {
    if (err instanceof ApiError) {
      otpError.value = err.message;
    } else {
      otpError.value = 'Invalid verification code. Please try again.';
    }
  } finally {
    otpVerifying.value = false;
  }
}

/**
 * Go on with the key that the files of the workspace need. A new one would lose them.
 * @returns false when the user cannot open that key
 */
async function enableWithKeptKey(orgId: string): Promise<boolean> {
  const { kind } = await encryption.readWorkspaceKey(orgId, { fresh: true });
  if (kind === 'key') {
    await encryptionService.enableWorkspaceEncryption(orgId, { reuseKey: true });
    return true;
  }
  toast.error(
    kind === 'noShare'
      ? 'You do not hold the key that the files of this workspace need. Ask an owner or admin who can open them to enable encryption.'
      : i18n.global.t(kind === 'notOpened' ? 'encryption.errorKeyShare' : 'encryption.errorFailed')
  );
  return false;
}

async function performEnableEncryption() {
  if (!authStore.currentOrganizationId) return;

  encryptionEnabling.value = true;
  try {
    const orgId = authStore.currentOrganizationId;
    if (currentOrg.value?.hasFileKeys) {
      if (!(await enableWithKeptKey(orgId))) return;
    } else if ((await enableWithNewKey(orgId)) === 'classical') {
      toast.info(i18n.global.t('keyShares.enabledClassical'), CLASSICAL_NOTE_MS);
    }

    await orgsStore.fetchOrganization();
    toast.success('End-to-end encryption enabled for this workspace.');
    // A kept key share, or one made with no hybrid key, may still be classical
    startKeyUpgrade();
    showEncryptConfirm.value = false;
  } catch (err) {
    if (err instanceof ApiError) {
      toast.error(err.message);
    } else {
      toast.error('Failed to enable encryption.');
    }
  } finally {
    encryptionEnabling.value = false;
  }
}

async function handleDisableEncryption() {
  if (!authStore.currentOrganizationId || !currentOrg.value) return;

  encryptionDisabling.value = true;
  try {
    await encryptionService.requestDisableEncryption(
      authStore.currentOrganizationId,
      currentOrg.value.name
    );
    // Open OTP modal for disable
    otpAction.value = 'disable';
    otpCode.value = '';
    otpError.value = null;
    otpVerified.value = false;
    showOtpModal.value = true;
  } catch (err) {
    if (err instanceof ApiError) {
      toast.error(formatRefusal(err) ?? err.message);
    } else {
      toast.error('Failed to request encryption disable.');
    }
  } finally {
    encryptionDisabling.value = false;
  }
}

async function performDisableEncryption() {
  if (!authStore.currentOrganizationId) return;

  encryptionDisabling.value = true;
  try {
    await encryptionService.disableWorkspaceEncryption(authStore.currentOrganizationId);
    await orgsStore.fetchOrganization();
    toast.success(
      'Encryption disabled. Encrypted page content will be deleted in 7 days. Encrypted files are kept.'
    );
  } catch (err) {
    if (err instanceof ApiError) {
      toast.error(err.message);
    } else {
      toast.error('Failed to disable encryption.');
    }
  } finally {
    encryptionDisabling.value = false;
  }
}

async function handleCancelDisable() {
  if (!authStore.currentOrganizationId) return;

  encryptionEnabling.value = true;
  try {
    await encryptionService.cancelDisableEncryption(authStore.currentOrganizationId);
    await orgsStore.fetchOrganization();
    toast.success('Encryption re-enabled. Data purge cancelled.');
  } catch (err) {
    if (err instanceof ApiError) {
      toast.error(err.message);
    } else {
      toast.error('Failed to cancel encryption disable.');
    }
  } finally {
    encryptionEnabling.value = false;
  }
}

// Load initial data
async function loadData() {
  loading.value = true;
  error.value = null;
  try {
    await orgsStore.fetchOrganization();
    if (currentOrg.value) {
      form.value = {
        name: currentOrg.value.name,
        slug: currentOrg.value.slug,
        allowedDomains: currentOrg.value.allowedDomains?.join(', ') || '',
        aiEnabled: currentOrg.value.aiEnabled,
      };
    }
  } catch (err) {
    if (err instanceof ApiError) {
      error.value = err.message;
    } else {
      error.value = 'Failed to load organization settings';
    }
  } finally {
    loading.value = false;
  }
}

// Watch for organization changes
watch(
  () => authStore.currentOrganizationId,
  () => {
    loadData();
  }
);

onMounted(loadData);

async function handleSave() {
  saving.value = true;
  error.value = null;
  success.value = null;

  try {
    // Convert comma-separated domains to array
    const domainsArray = form.value.allowedDomains
      ? form.value.allowedDomains
          .split(',')
          .map((d) => d.trim().toLowerCase())
          .filter((d) => d.length > 0)
      : [];

    await orgsStore.updateOrganization({
      name: form.value.name,
      slug: form.value.slug,
      allowedDomains: domainsArray,
      aiEnabled: form.value.aiEnabled,
    });
    success.value = 'Settings saved successfully';
    // Auto-hide success after 3s
    setTimeout(() => {
      success.value = null;
    }, 3000);
  } catch (err) {
    if (err instanceof ApiError) {
      error.value = err.message;
    } else {
      error.value = 'Failed to save settings';
    }
  } finally {
    saving.value = false;
  }
}

// Logo upload
function openLogoFileDialog() {
  logoFileInputRef.value?.click();
}

async function handleLogoSelect(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file || !authStore.currentOrganizationId) return;

  logoUploading.value = true;
  logoProgress.value = 0;

  try {
    const result = await uploadWorkspaceFile(
      authStore.currentOrganizationId,
      file,
      // It stays readable, also in an encrypted workspace
      { purpose: 'logo' },
      (loaded, total) => {
        logoProgress.value = Math.round((loaded / total) * 100);
      }
    );
    await orgsStore.updateOrganization({ logoUrl: result.file.url });
  } catch {
    toast.error('Failed to upload logo');
  } finally {
    logoUploading.value = false;
    logoProgress.value = 0;
    if (input) input.value = '';
  }
}

async function removeLogo() {
  try {
    await orgsStore.updateOrganization({ logoUrl: null });
  } catch {
    toast.error('Failed to remove logo');
  }
}

// Delete confirmation
const showDeleteConfirm = ref(false);
const deleteConfirmText = ref('');

function openDeleteConfirm() {
  showDeleteConfirm.value = true;
  deleteConfirmText.value = '';
}

function closeDeleteConfirm() {
  showDeleteConfirm.value = false;
  deleteConfirmText.value = '';
}

async function handleDelete() {
  if (deleteConfirmText.value !== currentOrg.value?.name) {
    return;
  }

  saving.value = true;
  error.value = null;

  try {
    await orgsStore.deleteOrganization();
    router.push({ name: 'dashboard' });
  } catch (err) {
    if (err instanceof ApiError) {
      error.value = err.message;
    } else {
      error.value = 'Failed to delete organization';
    }
    saving.value = false;
  }
}
</script>

<template>
  <div class="settings-page">
    <!-- Page Header -->
    <header class="page-header">
      <div class="header-content">
        <h1 class="page-title">Settings</h1>
        <p class="page-description">Manage your organization's profile, security, and features</p>
      </div>
      <div v-if="currentOrg" class="org-badge">
        <span
          class="org-avatar"
          :style="
            currentOrg.logoUrl
              ? { backgroundColor: 'transparent' }
              : avatarStyle(currentOrg.accentColor)
          "
        >
          <img
            v-if="currentOrg.logoUrl"
            :src="resolveUploadUrl(currentOrg.logoUrl)"
            :alt="currentOrg.name"
            class="org-avatar-img"
          />
          <template v-else>{{ currentOrg.name.charAt(0).toUpperCase() }}</template>
        </span>
        <span class="org-name">{{ currentOrg.name }}</span>
      </div>
    </header>

    <!-- Loading State -->
    <div v-if="loading" class="loading-state">
      <div class="loading-spinner"></div>
      <p>Loading settings...</p>
    </div>

    <template v-else>
      <!-- Notifications -->
      <Transition name="slide-fade">
        <div v-if="error" class="notification notification--error">
          <svg class="notification-icon" width="18" height="18" viewBox="0 0 18 18" fill="none">
            <circle cx="9" cy="9" r="8" stroke="currentColor" stroke-width="1.5" />
            <path
              d="M9 5V10M9 12.5V13"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
            />
          </svg>
          <span>{{ error }}</span>
          <button class="notification-close" @click="error = null">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path
                d="M3 3L11 11M11 3L3 11"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </div>
      </Transition>

      <Transition name="slide-fade">
        <div v-if="success" class="notification notification--success">
          <svg class="notification-icon" width="18" height="18" viewBox="0 0 18 18" fill="none">
            <circle cx="9" cy="9" r="8" stroke="currentColor" stroke-width="1.5" />
            <path
              d="M5.5 9L8 11.5L12.5 6.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span>{{ success }}</span>
        </div>
      </Transition>

      <form class="settings-form" @submit.prevent="handleSave">
        <!-- General Settings -->
        <section class="settings-section">
          <div class="section-header">
            <div class="section-icon">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <rect
                  x="3"
                  y="3"
                  width="14"
                  height="14"
                  rx="3"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <path
                  d="M7 10H13M7 7H10"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
              </svg>
            </div>
            <div class="section-header-text">
              <h2 class="section-title">General</h2>
              <p class="section-description">Basic organization information</p>
            </div>
          </div>

          <div class="section-content">
            <div class="field">
              <label for="org-name" class="field-label">Organization name</label>
              <input
                id="org-name"
                v-model="form.name"
                type="text"
                class="field-input"
                placeholder="Acme Inc."
                :disabled="saving || !orgsStore.canManageSettings"
              />
            </div>

            <!-- Logo Upload -->
            <div class="field logo-upload">
              <span class="field-label">Logo</span>
              <div class="logo-row">
                <div class="logo-preview">
                  <img
                    v-if="currentOrg?.logoUrl"
                    :src="resolveUploadUrl(currentOrg.logoUrl)"
                    :alt="currentOrg.name"
                    class="logo-image"
                  />
                  <span
                    v-else
                    class="logo-placeholder"
                    :style="avatarStyle(currentOrg?.accentColor)"
                  >
                    {{ currentOrg?.name.charAt(0).toUpperCase() }}
                  </span>
                </div>
                <div v-if="logoUploading" class="logo-progress">
                  <div class="logo-progress-bar" :style="{ width: `${logoProgress}%` }"></div>
                  <span class="logo-progress-text">Uploading...</span>
                </div>
                <div v-else-if="orgsStore.canManageSettings" class="logo-actions">
                  <input
                    ref="logoFileInputRef"
                    type="file"
                    accept="image/*"
                    class="sr-only"
                    @change="handleLogoSelect"
                  />
                  <button type="button" class="logo-upload-btn" @click="openLogoFileDialog">
                    Upload logo
                  </button>
                  <button
                    v-if="currentOrg?.logoUrl"
                    type="button"
                    class="logo-remove-btn"
                    @click="removeLogo"
                  >
                    Remove logo
                  </button>
                </div>
              </div>
            </div>

            <div class="field">
              <label for="org-slug" class="field-label">URL slug</label>
              <div class="field-input-group">
                <span class="field-prefix">{{ hostPrefix }}</span>
                <input
                  id="org-slug"
                  v-model="form.slug"
                  type="text"
                  class="field-input field-input--grouped"
                  placeholder="acme"
                  :disabled="saving || !orgsStore.canManageSettings"
                />
              </div>
              <p class="field-hint">Used in URLs to identify your organization</p>
            </div>
          </div>
        </section>

        <!-- Security Settings (Owner only) -->
        <section v-if="orgsStore.isOwner" class="settings-section">
          <div class="section-header">
            <div class="section-icon section-icon--security">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path
                  d="M10 2L3 5V9.5C3 13.64 5.95 17.52 10 18.5C14.05 17.52 17 13.64 17 9.5V5L10 2Z"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linejoin="round"
                />
                <path
                  d="M7 10L9 12L13 8"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </div>
            <div class="section-header-text">
              <h2 class="section-title">Security</h2>
              <p class="section-description">Control who can join your organization</p>
            </div>
          </div>

          <div class="section-content">
            <div class="field">
              <label for="allowed-domains" class="field-label">
                Email domain restriction
                <span class="field-label-badge">Owner only</span>
              </label>
              <input
                id="allowed-domains"
                v-model="form.allowedDomains"
                type="text"
                class="field-input"
                placeholder="example.com, company.org"
                :disabled="saving"
              />
              <p class="field-hint">
                Only allow invites to email addresses from these domains. Separate multiple domains
                with commas. Leave empty to allow any domain.
              </p>
            </div>
          </div>
        </section>

        <!-- E2EE Encryption (Owner only) -->
        <section v-if="orgsStore.isOwner" class="settings-section">
          <div class="section-header">
            <div class="section-icon section-icon--encryption">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <rect
                  x="4"
                  y="9"
                  width="12"
                  height="9"
                  rx="2"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <path
                  d="M7 9V6a3 3 0 0 1 6 0v3"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
              </svg>
            </div>
            <div class="section-header-text">
              <h2 class="section-title">End-to-End Encryption</h2>
              <p class="section-description">
                Encrypt all page content so only workspace members can read it
              </p>
            </div>
          </div>

          <div class="section-content">
            <!-- State 1: Encryption is active -->
            <div
              v-if="isOrgEncrypted && !isInGracePeriod"
              class="encryption-status encryption-status--active"
            >
              <svg
                class="encryption-status-icon"
                width="18"
                height="18"
                viewBox="0 0 18 18"
                fill="none"
              >
                <circle cx="9" cy="9" r="8" stroke="currentColor" stroke-width="1.5" />
                <path
                  d="M5.5 9L8 11.5L12.5 6.5"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              <div>
                <div class="encryption-status-title">Encryption is active</div>
                <p class="encryption-status-text">
                  All new pages in this workspace are end-to-end encrypted. Only members with the
                  workspace key can decrypt content.
                </p>
              </div>
            </div>
            <KeyShareCount v-if="isOrgEncrypted && currentOrg" :organization-id="currentOrg.id" />
            <div v-if="isOrgEncrypted && !isInGracePeriod" class="encryption-disable-section">
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                :disabled="saving || encryptionDisabling"
                @click="handleDisableEncryption"
              >
                {{ encryptionDisabling ? 'Requesting...' : 'Disable encryption' }}
              </button>
              <button
                type="button"
                class="btn-link btn-link--muted"
                @click="showRecoveryModal = true"
              >
                Forgot passphrase?
              </button>
            </div>

            <!-- State 2: Grace period (disabling) -->
            <div v-else-if="isInGracePeriod" class="encryption-status encryption-status--warning">
              <svg
                class="encryption-status-icon"
                width="18"
                height="18"
                viewBox="0 0 18 18"
                fill="none"
              >
                <circle cx="9" cy="9" r="8" stroke="currentColor" stroke-width="1.5" />
                <path
                  d="M9 5V10M9 12.5V13"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
              </svg>
              <div>
                <div class="encryption-status-title">Encryption disabled — grace period active</div>
                <p class="encryption-status-text">
                  Encrypted page content will be permanently deleted in
                  <strong
                    >{{ gracePeriodDaysRemaining }} day{{
                      gracePeriodDaysRemaining !== 1 ? 's' : ''
                    }}</strong
                  >. New pages and files are no longer encrypted. Files that are already encrypted
                  are kept, and members open them with their passphrase. You can cancel this to
                  re-enable encryption and keep all encrypted data.
                </p>
              </div>
            </div>
            <div v-if="isInGracePeriod" class="encryption-grace-actions">
              <button
                type="button"
                class="btn btn--encryption"
                :disabled="saving || encryptionEnabling"
                @click="handleCancelDisable"
              >
                {{ encryptionEnabling ? 'Re-enabling...' : 'Cancel and re-enable encryption' }}
              </button>
            </div>

            <!-- State 3: Encryption not enabled -->
            <div v-else class="encryption-enable">
              <p class="encryption-enable-text">
                Enable end-to-end encryption to protect page content. Once enabled, the server will
                never have access to plaintext content.
              </p>
              <div class="encryption-enable-warnings">
                <p class="encryption-warnings-title">The following features will be unavailable:</p>
                <div class="encryption-warning">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M7 1L13 12H1L7 1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M7 5V7.5M7 9.5V10"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span>Server-side full-text search (client-side search still works)</span>
                </div>
                <div class="encryption-warning">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M7 1L13 12H1L7 1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M7 5V7.5M7 9.5V10"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span>AI-powered writing (generate, expand, summarise, improve)</span>
                </div>
                <div class="encryption-warning">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M7 1L13 12H1L7 1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M7 5V7.5M7 9.5V10"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span>AI translation</span>
                </div>
                <div class="encryption-warning">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M7 1L13 12H1L7 1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M7 5V7.5M7 9.5V10"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span>Public page sharing and share-token access</span>
                </div>
                <div class="encryption-warning">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M7 1L13 12H1L7 1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M7 5V7.5M7 9.5V10"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span>Server-side data exports (GDPR exports will contain ciphertext)</span>
                </div>
                <div class="encryption-warning">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M7 1L13 12H1L7 1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M7 5V7.5M7 9.5V10"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span>Server-side backups (backup content will be ciphertext)</span>
                </div>
              </div>
              <button
                type="button"
                class="btn btn--encryption"
                :disabled="saving || encryptionEnabling"
                @click="handleEnableEncryption"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <rect
                    x="3"
                    y="7"
                    width="10"
                    height="7"
                    rx="1.5"
                    stroke="currentColor"
                    stroke-width="1.3"
                  />
                  <path
                    d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linecap="round"
                  />
                </svg>
                <span>Enable End-to-End Encryption</span>
              </button>
            </div>
          </div>
        </section>

        <!-- Encryption Confirmation Modal -->
        <Teleport to="body">
          <Transition name="modal">
            <div
              v-if="showEncryptConfirm"
              class="modal-backdrop"
              @click.self="showEncryptConfirm = false"
            >
              <div class="modal modal--encryption">
                <div class="modal-header modal-header--encryption">
                  <div class="modal-icon modal-icon--encryption">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                      <rect
                        x="5"
                        y="11"
                        width="14"
                        height="10"
                        rx="2"
                        stroke="currentColor"
                        stroke-width="1.5"
                      />
                      <path
                        d="M8 11V8a4 4 0 0 1 8 0v3"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                      />
                    </svg>
                  </div>
                  <h2 class="modal-title">Enable Encryption</h2>
                </div>

                <div class="modal-body">
                  <p class="modal-text">
                    You are about to enable end-to-end encryption for
                    <strong>{{ currentOrg?.name }}</strong>. The following features will become
                    unavailable:
                  </p>
                  <ul class="modal-list">
                    <li>Server-side full-text search</li>
                    <li>AI-powered writing and translation</li>
                    <li>Public page sharing and share-token access</li>
                    <li>Server-side data exports and backups of page content</li>
                    <li>Members will need encryption keys to view content</li>
                  </ul>
                  <p class="modal-text modal-text--warning">
                    If you disable encryption later, encrypted page content is deleted after 7 days.
                    Files stay encrypted, and members need their passphrase to open them.
                  </p>
                </div>

                <div class="modal-footer">
                  <button
                    type="button"
                    class="btn btn--ghost"
                    :disabled="encryptionEnabling"
                    @click="showEncryptConfirm = false"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="btn btn--encryption"
                    :disabled="encryptionEnabling"
                    @click="confirmEnableEncryption"
                  >
                    {{ encryptionEnabling ? 'Enabling...' : 'Yes, enable encryption' }}
                  </button>
                </div>
              </div>
            </div>
          </Transition>
        </Teleport>

        <!-- OTP Verification Modal -->
        <Teleport to="body">
          <Transition name="modal">
            <div v-if="showOtpModal" class="modal-backdrop" @click.self="showOtpModal = false">
              <div class="modal modal--encryption">
                <div class="modal-header modal-header--encryption">
                  <div class="modal-icon modal-icon--encryption">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                      <rect
                        x="3"
                        y="11"
                        width="18"
                        height="11"
                        rx="2"
                        stroke="currentColor"
                        stroke-width="1.5"
                      />
                      <path
                        d="M7 11V7a5 5 0 0 1 10 0v4"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                      />
                    </svg>
                  </div>
                  <h2 class="modal-title">Verify your identity</h2>
                </div>

                <div class="modal-body">
                  <p class="modal-text">
                    A 6-digit verification code has been sent to your email address. Enter it below
                    to
                    <strong>{{ otpAction === 'enable' ? 'enable' : 'disable' }}</strong>
                    encryption for <strong>{{ currentOrg?.name }}</strong>.
                  </p>

                  <div class="field">
                    <label class="field-label" for="otp-code">Verification code</label>
                    <input
                      id="otp-code"
                      v-model="otpCode"
                      type="text"
                      inputmode="numeric"
                      pattern="[0-9]*"
                      maxlength="6"
                      autocomplete="one-time-code"
                      class="field-input field-input--otp"
                      placeholder="000000"
                      @keyup.enter="handleVerifyOtp"
                    />
                    <p v-if="otpError" class="field-error">{{ otpError }}</p>
                    <p class="field-hint">This code expires in 10 minutes.</p>
                  </div>
                </div>

                <div class="modal-footer">
                  <button
                    type="button"
                    class="btn btn--ghost"
                    :disabled="otpVerifying"
                    @click="showOtpModal = false"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="btn btn--encryption"
                    :disabled="otpCode.length !== 6 || otpVerifying"
                    @click="handleVerifyOtp"
                  >
                    {{ otpVerifying ? 'Verifying...' : 'Verify and proceed' }}
                  </button>
                </div>
              </div>
            </div>
          </Transition>
        </Teleport>

        <!-- Encryption Recovery Modal -->
        <EncryptionRecoveryModal
          :open="showRecoveryModal"
          @close="showRecoveryModal = false"
          @recovered="showRecoveryModal = false"
        />

        <!-- Features Settings -->
        <section class="settings-section">
          <div class="section-header">
            <div class="section-icon section-icon--features">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path
                  d="M10 2L12.09 7.26L18 8.27L14 12.14L14.82 18.02L10 15.27L5.18 18.02L6 12.14L2 8.27L7.91 7.26L10 2Z"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linejoin="round"
                />
              </svg>
            </div>
            <div class="section-header-text">
              <h2 class="section-title">Features</h2>
              <p class="section-description">Enable or disable capabilities</p>
            </div>
          </div>

          <div class="section-content">
            <div class="toggle-row">
              <div class="toggle-info">
                <div class="toggle-label">AI-powered writing</div>
                <p class="toggle-description">
                  Enable intelligent writing assistance, suggestions, and content generation
                </p>
              </div>
              <label class="toggle">
                <input
                  id="ai-enabled"
                  v-model="form.aiEnabled"
                  type="checkbox"
                  :disabled="saving || !orgsStore.canManageSettings"
                />
                <span class="toggle-track">
                  <span class="toggle-thumb"></span>
                </span>
              </label>
            </div>
          </div>
        </section>

        <section v-if="orgsStore.isAdmin" class="settings-section">
          <div class="section-header">
            <div class="section-header-text">
              <h2 class="section-title">{{ $t('savedCopiesAdmin.title') }}</h2>
              <p class="section-description">
                {{ $t('savedCopiesAdmin.settingsDescription') }}
              </p>
            </div>
          </div>
          <div class="section-content">
            <RouterLink
              :to="{ name: 'organization-saved-copies' }"
              class="saved-copies-link"
              data-test="saved-copies-link"
            >
              {{ $t('savedCopiesAdmin.settingsLink') }}
            </RouterLink>
          </div>
        </section>

        <!-- Save Actions -->
        <div v-if="orgsStore.canManageSettings" class="form-actions">
          <button type="submit" class="btn btn--primary" :disabled="saving">
            <svg
              v-if="saving"
              class="btn-spinner"
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
            >
              <circle
                cx="8"
                cy="8"
                r="6"
                stroke="currentColor"
                stroke-width="2"
                stroke-dasharray="28"
                stroke-dashoffset="7"
              />
            </svg>
            <span>{{ saving ? 'Saving...' : 'Save changes' }}</span>
          </button>
        </div>
      </form>

      <!-- Danger Zone (Owner only) -->
      <section v-if="orgsStore.isOwner" class="danger-zone">
        <div class="danger-header">
          <svg class="danger-icon" width="20" height="20" viewBox="0 0 20 20" fill="none">
            <path
              d="M10 2L18 17H2L10 2Z"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linejoin="round"
            />
            <path
              d="M10 8V11M10 14V14.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
            />
          </svg>
          <h2 class="danger-title">Danger Zone</h2>
        </div>

        <div class="danger-card">
          <div class="danger-content">
            <h3 class="danger-action-title">Delete this organization</h3>
            <p class="danger-action-description">
              Once deleted, all pages, members, and settings will be permanently removed. This
              action cannot be undone.
            </p>
          </div>
          <button
            type="button"
            class="btn btn--danger"
            :disabled="saving"
            @click="openDeleteConfirm"
          >
            Delete organization
          </button>
        </div>
      </section>
    </template>

    <!-- Delete Confirmation Modal -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="showDeleteConfirm" class="modal-backdrop" @click.self="closeDeleteConfirm">
          <div class="modal modal--danger">
            <div class="modal-header">
              <div class="modal-icon">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M12 3L21 20H3L12 3Z"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linejoin="round"
                  />
                  <path
                    d="M12 10V13M12 16V16.5"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                  />
                </svg>
              </div>
              <h2 class="modal-title">Delete Organization</h2>
            </div>

            <div class="modal-body">
              <p class="modal-text">
                This will permanently delete <strong>{{ currentOrg?.name }}</strong> and all
                associated data including:
              </p>
              <ul class="modal-list">
                <li>All pages and their content</li>
                <li>Member access and invitations</li>
                <li>Organization settings</li>
              </ul>

              <div class="field">
                <label class="field-label">
                  Type <code class="confirm-code">{{ currentOrg?.name }}</code> to confirm
                </label>
                <input
                  v-model="deleteConfirmText"
                  type="text"
                  class="field-input"
                  :placeholder="currentOrg?.name"
                  autocomplete="off"
                />
              </div>
            </div>

            <div class="modal-footer">
              <button
                type="button"
                class="btn btn--ghost"
                :disabled="saving"
                @click="closeDeleteConfirm"
              >
                Cancel
              </button>
              <button
                type="button"
                class="btn btn--danger"
                :disabled="deleteConfirmText !== currentOrg?.name || saving"
                @click="handleDelete"
              >
                {{ saving ? 'Deleting...' : 'I understand, delete this organization' }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <SetupPassphraseDialog
      :open="showSetupDialog"
      @close="showSetupDialog = false"
      @done="handleSetupDone"
    />
  </div>
</template>

<style scoped>
.settings-page {
  max-width: 680px;
  margin: 0 auto;
  padding: var(--space-8) var(--space-4);
}

/* Page Header */
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  margin-bottom: var(--space-8);
  padding-bottom: var(--space-6);
  border-bottom: 1px solid var(--color-border);
}

.header-content {
  flex: 1;
}

.page-title {
  margin: 0 0 var(--space-1);
  font-size: var(--text-2xl);
  font-weight: 700;
  color: var(--color-text-primary);
  letter-spacing: -0.02em;
}

.page-description {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}

.org-badge {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-full);
}

.org-avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  font-size: 11px;
  font-weight: 600;
  color: var(--color-on-accent);
  background-color: var(--color-accent-solid);
  border-radius: var(--radius-sm);
}

.org-avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: var(--radius-sm);
}

.org-name {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-secondary);
}

/* Visually hidden file input */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Logo Upload */
.logo-row {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}

.logo-preview {
  flex-shrink: 0;
}

.logo-image {
  width: 48px;
  height: 48px;
  object-fit: cover;
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
}

.logo-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--color-on-accent);
  background-color: var(--color-accent-solid);
  border-radius: var(--radius-md);
}

.logo-actions {
  display: flex;
  gap: var(--space-2);
  align-items: center;
}

.logo-upload-btn,
.logo-remove-btn {
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.logo-upload-btn {
  color: var(--color-accent);
  background: var(--color-accent-subtle);
  border: 1px solid transparent;
}

.logo-upload-btn:hover {
  background: color-mix(in srgb, var(--color-accent) 15%, transparent);
}

.logo-remove-btn {
  color: var(--color-text-tertiary);
  background: transparent;
  border: 1px solid var(--color-border);
}

.logo-remove-btn:hover {
  color: var(--color-error);
  border-color: var(--color-error);
}

.logo-progress {
  position: relative;
  display: flex;
  align-items: center;
  width: 160px;
  height: 32px;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
}

.logo-progress-bar {
  position: absolute;
  bottom: 0;
  left: 0;
  height: 3px;
  background: var(--color-accent);
  border-radius: 0 0 var(--radius-md) var(--radius-md);
  transition: width 0.2s ease;
}

.logo-progress-text {
  padding: 0 var(--space-3);
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

/* Loading State */
.loading-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-16) 0;
  color: var(--color-text-tertiary);
}

.loading-spinner {
  width: 28px;
  height: 28px;
  border: 2px solid var(--color-border);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* Notifications */
.notification {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
  font-size: var(--text-sm);
  border-radius: var(--radius-lg);
  animation: slideIn 0.2s ease-out;
}

@keyframes slideIn {
  from {
    opacity: 0;
    transform: translateY(-8px);
  }
}

.notification--error {
  color: var(--color-error);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-error) 8%, transparent),
    color-mix(in srgb, var(--color-error) 4%, transparent)
  );
  border: 1px solid color-mix(in srgb, var(--color-error) 20%, transparent);
}

.notification--success {
  color: var(--color-success);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-success) 8%, transparent),
    color-mix(in srgb, var(--color-success) 4%, transparent)
  );
  border: 1px solid color-mix(in srgb, var(--color-success) 20%, transparent);
}

.notification-icon {
  flex-shrink: 0;
}

.notification-close {
  margin-left: auto;
  padding: var(--space-1);
  color: inherit;
  cursor: pointer;
  background: none;
  border: none;
  border-radius: var(--radius-sm);
  opacity: 0.6;
  transition: opacity var(--transition-fast);
}

.notification-close:hover {
  opacity: 1;
}

/* Slide-fade transition */
.slide-fade-enter-active,
.slide-fade-leave-active {
  transition: all 0.2s ease;
}

.slide-fade-enter-from,
.slide-fade-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}

/* Settings Sections */
.settings-section {
  margin-bottom: var(--space-6);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  overflow: hidden;
  transition: border-color var(--transition-fast);
}

.settings-section:hover {
  border-color: var(--color-border-strong);
}

.section-header {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
  padding: var(--space-5) var(--space-5) var(--space-4);
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--color-accent) 3%, var(--color-surface)) 0%,
    var(--color-surface) 100%
  );
  border-bottom: 1px solid var(--color-border-subtle);
}

.section-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  color: var(--color-accent);
  background: var(--color-accent-subtle);
  border-radius: var(--radius-md);
}

.section-icon--security {
  color: #5a9a6b;
  background: rgba(90, 154, 107, 0.1);
}

.section-icon--features {
  color: #c4973b;
  background: rgba(196, 151, 59, 0.1);
}

.section-icon--encryption {
  color: #7c6bc4;
  background: rgba(124, 107, 196, 0.1);
}

.section-header-text {
  flex: 1;
  padding-top: 2px;
}

.section-title {
  margin: 0 0 2px;
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--color-text-primary);
}

.section-description {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

.section-content {
  padding: var(--space-5);
}

/* Form Fields */
.field {
  margin-bottom: var(--space-5);
}

.field:last-child {
  margin-bottom: 0;
}

.field-label {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
}

.field-label-badge {
  padding: 2px 6px;
  font-size: 10px;
  font-weight: 600;
  color: var(--color-accent);
  text-transform: uppercase;
  letter-spacing: 0.03em;
  background: var(--color-accent-subtle);
  border-radius: var(--radius-sm);
}

.field-input {
  width: 100%;
  padding: var(--space-3) var(--space-4);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  outline: none;
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.04);
  transition: all var(--transition-fast);
}

.field-input::placeholder {
  color: var(--color-text-tertiary);
}

.field-input:hover:not(:disabled) {
  border-color: var(--color-border-input-hover);
}

.field-input:focus {
  border-color: var(--color-accent);
  box-shadow:
    inset 0 1px 2px rgba(0, 0, 0, 0.04),
    0 0 0 3px var(--color-focus-ring);
}

.field-input:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.field-input-group {
  display: flex;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  transition: all var(--transition-fast);
}

.field-input-group:hover {
  border-color: var(--color-border-input-hover);
}

.field-input-group:focus-within {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-focus-ring);
}

.field-prefix {
  display: flex;
  align-items: center;
  padding: 0 var(--space-3);
  font-family: var(--font-family-mono);
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
  white-space: nowrap;
  background: var(--color-surface-sunken);
  border-right: 1px solid var(--color-border);
}

.field-input--grouped {
  border: none;
  border-radius: 0;
  box-shadow: none;
}

.field-input--grouped:focus {
  box-shadow: none;
}

.field-hint {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

/* Toggle Row */
.toggle-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.toggle-info {
  flex: 1;
}

.toggle-label {
  margin-bottom: var(--space-1);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
}

.toggle-description {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

/* Custom Toggle */
.toggle {
  position: relative;
  flex-shrink: 0;
  cursor: pointer;
}

.toggle input {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.toggle-track {
  display: flex;
  align-items: center;
  width: 44px;
  height: 24px;
  padding: 2px;
  background: var(--color-border-strong);
  border-radius: var(--radius-full);
  transition: background var(--transition-fast);
}

.toggle input:checked + .toggle-track {
  background: var(--color-accent);
}

.toggle input:disabled + .toggle-track {
  cursor: not-allowed;
  opacity: 0.5;
}

.toggle-thumb {
  width: 20px;
  height: 20px;
  background: white;
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
  transition: transform var(--transition-fast);
}

.toggle input:checked + .toggle-track .toggle-thumb {
  transform: translateX(20px);
}

/* Form Actions */
.form-actions {
  display: flex;
  justify-content: flex-end;
  margin-bottom: var(--space-8);
}

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-5);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  border: none;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.btn--primary {
  color: var(--color-on-accent);
  background: var(--color-accent-solid);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}

.btn--primary:hover:not(:disabled) {
  background: var(--color-accent-solid-hover);
  transform: translateY(-1px);
  box-shadow:
    0 2px 4px rgba(0, 0, 0, 0.15),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}

.btn--primary:active:not(:disabled) {
  transform: translateY(0);
}

.btn--ghost {
  color: var(--color-text-secondary);
  background: transparent;
}

.btn--ghost:hover:not(:disabled) {
  color: var(--color-text-primary);
  background: var(--color-hover);
}

.btn--danger {
  color: white;
  background: var(--color-error);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}

.btn--danger:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
  box-shadow:
    0 2px 4px rgba(0, 0, 0, 0.15),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}

.btn--danger:active:not(:disabled) {
  transform: translateY(0);
}

.btn-spinner {
  animation: spin 0.8s linear infinite;
}

/* Danger Zone */
.danger-zone {
  margin-top: var(--space-8);
  padding-top: var(--space-6);
  border-top: 1px dashed var(--color-border);
}

.danger-header {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}

.danger-icon {
  color: var(--color-error);
}

.danger-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-error);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.danger-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-error) 4%, var(--color-surface)) 0%,
    color-mix(in srgb, var(--color-error) 2%, var(--color-surface)) 100%
  );
  border: 1px solid color-mix(in srgb, var(--color-error) 20%, transparent);
  border-radius: var(--radius-lg);
}

.danger-content {
  flex: 1;
}

.danger-action-title {
  margin: 0 0 var(--space-1);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
}

.danger-action-description {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--color-text-secondary);
}

/* Modal */
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
}

.modal {
  width: 100%;
  max-width: 440px;
  background: var(--color-surface);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-xl);
  overflow: hidden;
}

.modal--danger {
  border: 1px solid color-mix(in srgb, var(--color-error) 30%, transparent);
}

.modal-header {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-5);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-error) 6%, var(--color-surface)) 0%,
    color-mix(in srgb, var(--color-error) 3%, var(--color-surface)) 100%
  );
  border-bottom: 1px solid var(--color-border);
}

.modal-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  color: var(--color-error);
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
  border-radius: var(--radius-md);
}

.modal-title {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--color-text-primary);
}

.modal-body {
  padding: var(--space-5);
}

.modal-text {
  margin: 0 0 var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.modal-list {
  margin: 0 0 var(--space-5);
  padding-left: var(--space-5);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.modal-list li {
  margin-bottom: var(--space-1);
}

.confirm-code {
  padding: 2px 6px;
  font-family: var(--font-family-mono);
  font-size: var(--text-xs);
  color: var(--color-error);
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
  border-radius: var(--radius-sm);
}

.modal-footer {
  display: flex;
  gap: var(--space-3);
  justify-content: flex-end;
  padding: var(--space-4) var(--space-5);
  background: var(--color-surface-sunken);
  border-top: 1px solid var(--color-border);
}

/* Modal Transitions */
.modal-enter-active,
.modal-leave-active {
  transition: all 0.2s ease;
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}

.modal-enter-from .modal,
.modal-leave-to .modal {
  transform: scale(0.95) translateY(10px);
}

.modal-enter-active .modal,
.modal-leave-active .modal {
  transition: all 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
}

/* Encryption Section */
.encryption-status {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-lg);
}

.encryption-status--active {
  color: #5a9a6b;
  background: linear-gradient(135deg, rgba(90, 154, 107, 0.08), rgba(90, 154, 107, 0.04));
  border: 1px solid rgba(90, 154, 107, 0.2);
}

.encryption-status-icon {
  flex-shrink: 0;
  margin-top: 1px;
}

.encryption-status-title {
  font-size: var(--text-sm);
  font-weight: 600;
  margin-bottom: var(--space-1);
}

.encryption-status-text {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  opacity: 0.85;
}

.encryption-enable-text {
  margin: 0 0 var(--space-4);
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.encryption-enable-warnings {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-5);
}

.encryption-warning {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-warning, #c4973b);
}

.btn--encryption {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: white;
  background: #7c6bc4;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}

.btn--encryption:hover:not(:disabled) {
  background: #6b5ab3;
  transform: translateY(-1px);
  box-shadow:
    0 2px 4px rgba(0, 0, 0, 0.15),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}

.btn--encryption:active:not(:disabled) {
  transform: translateY(0);
}

.modal--encryption {
  border: 1px solid rgba(124, 107, 196, 0.3);
}

.modal-header--encryption {
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #7c6bc4 6%, var(--color-surface)) 0%,
    color-mix(in srgb, #7c6bc4 3%, var(--color-surface)) 100%
  );
}

.modal-icon--encryption {
  color: #7c6bc4;
  background: rgba(124, 107, 196, 0.1);
}

.modal-text--warning {
  font-weight: 500;
  color: var(--color-warning, #c4973b);
}

/* Encryption warnings title */
.encryption-warnings-title {
  margin: 0 0 var(--space-2);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

/* Grace period status */
.encryption-status--warning {
  color: var(--color-warning, #c4973b);
  background: linear-gradient(135deg, rgba(196, 151, 59, 0.08), rgba(196, 151, 59, 0.04));
  border: 1px solid rgba(196, 151, 59, 0.2);
}

.encryption-grace-actions {
  margin-top: var(--space-4);
}

/* Disable link button */
.encryption-disable-section {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  margin-top: var(--space-4);
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-border-subtle);
}

.btn-link {
  padding: 0;
  font-family: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
  background: none;
  border: none;
  text-decoration: underline;
  text-underline-offset: 2px;
  transition: color var(--transition-fast);
}

.btn-link--muted {
  color: var(--color-text-tertiary);
}

.btn-link--muted:hover {
  color: var(--color-text-secondary);
}

.btn--sm {
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-xs);
}

/* OTP input */
.field-input--otp {
  font-family: var(--font-family-mono);
  font-size: var(--text-xl);
  font-weight: 600;
  text-align: center;
  letter-spacing: 0.3em;
}

.field-error {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  color: var(--color-error);
}
.saved-copies-link {
  font-weight: 500;
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.saved-copies-link:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
