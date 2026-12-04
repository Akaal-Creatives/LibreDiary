<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import BaseModal from '@/components/ui/BaseModal.vue';
import { useEncryption } from '@/composables/useEncryption';
import { useToast } from '@/composables/useToast';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { ApiError } from '@/services/api';
import { useAuthStore } from '@/stores/auth';

type UnlockError = 'errorEmpty' | 'errorWrong' | 'errorNetwork' | 'errorFailed';

const emit = defineEmits<{
  forgot: [];
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const encryption = useEncryption();
const toast = useToast();
const { open, dismiss, completeUnlock } = useUnlockPrompt();

const passphrase = ref('');
const reveal = ref(false);
const busy = ref(false);
const error = ref<UnlockError | null>(null);
const field = ref<HTMLInputElement>();
let returnFocusTo: HTMLElement | null = null;

watch(
  open,
  async (isOpen) => {
    passphrase.value = '';
    reveal.value = false;
    error.value = null;
    if (isOpen) {
      returnFocusTo = document.activeElement as HTMLElement | null;
      await nextTick();
      field.value?.focus();
    } else {
      // After the next render, so that a hidden banner button is visible again
      await nextTick();
      if (returnFocusTo?.isConnected) returnFocusTo.focus();
    }
  },
  { immediate: true }
);

function fail(reason: UnlockError) {
  error.value = reason;
  field.value?.focus();
}

function unlockFailure(cause: unknown): UnlockError {
  // Not a server error: the private key did not open with this passphrase
  if (!(cause instanceof ApiError)) {
    passphrase.value = '';
    return 'errorWrong';
  }
  if (cause.code === 'NETWORK_ERROR') return 'errorNetwork';
  console.error('Failed to unlock the workspace:', cause);
  return 'errorFailed';
}

async function submit() {
  if (busy.value) return;
  error.value = null;
  if (!passphrase.value) return fail('errorEmpty');

  const userId = authStore.user?.id;
  const orgId = authStore.currentOrganizationId;
  if (!orgId) throw new Error('Unlock without a current workspace');

  busy.value = true;
  field.value?.focus();
  try {
    try {
      await encryption.unlock(passphrase.value);
    } catch (cause) {
      return fail(unlockFailure(cause));
    }
    // The session ended while the key was derived: keep no key
    if (authStore.user?.id !== userId) {
      encryption.clearKeys();
      encryption.isSetUp.value = false;
      return;
    }
    passphrase.value = '';
    await finish(orgId);
  } finally {
    busy.value = false;
  }
}

/** The passphrase was right: check that it also opens this workspace. */
async function finish(orgId: string) {
  // Asked for from a workspace that is not encrypted: there is no key to fetch
  if (!authStore.currentOrganization?.isEncrypted) {
    open.value = false;
    return;
  }
  const key = await encryption.getWorkspaceKey(orgId);
  // The user moved to another workspace meanwhile
  if (authStore.currentOrganizationId !== orgId) return;
  if (key) {
    completeUnlock();
  } else {
    toast.error(t('encryption.errorNoAccess'));
    dismiss();
  }
}

function leave() {
  if (!busy.value) dismiss();
}
</script>

<template>
  <BaseModal
    :open="open"
    :close-on-backdrop="false"
    aria-labelledby="unlock-modal-title"
    @close="leave"
  >
    <form class="unlock-modal" novalidate :aria-busy="busy" @submit.prevent="submit">
      <div class="unlock-modal__header">
        <h2 id="unlock-modal-title" class="unlock-modal__title">
          {{ t('encryption.unlockTitle') }}
        </h2>
        <p class="unlock-modal__subtitle">{{ t('encryption.unlockBody') }}</p>
      </div>

      <label for="unlock-passphrase" class="unlock-modal__label">
        {{ t('encryption.passphraseLabel') }}
      </label>
      <div class="unlock-modal__field">
        <input
          id="unlock-passphrase"
          ref="field"
          v-model="passphrase"
          data-testid="unlock-passphrase"
          class="unlock-modal__input"
          :type="reveal ? 'text' : 'password'"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          dir="auto"
          :readonly="busy"
          :aria-invalid="!!error"
          :aria-describedby="error ? 'unlock-error' : undefined"
        />
        <button
          type="button"
          data-testid="unlock-toggle"
          class="unlock-modal__toggle"
          :aria-pressed="reveal"
          :aria-label="t(reveal ? 'encryption.hidePassphrase' : 'encryption.showPassphrase')"
          :disabled="busy"
          @click="reveal = !reveal"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linejoin="round"
            />
            <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.5" />
            <path
              v-if="reveal"
              d="M4 20L20 4"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
            />
          </svg>
        </button>
      </div>
      <p v-if="error" id="unlock-error" class="unlock-modal__error" role="alert">
        {{ t(`encryption.${error}`) }}
      </p>

      <button
        type="button"
        data-testid="unlock-forgot"
        class="unlock-modal__link"
        :disabled="busy"
        @click="emit('forgot')"
      >
        {{ t('encryption.forgotPassphrase') }}
      </button>

      <div class="unlock-modal__actions">
        <button
          type="button"
          data-testid="unlock-not-now"
          class="unlock-modal__btn unlock-modal__btn--secondary"
          :disabled="busy"
          @click="leave"
        >
          {{ t('encryption.notNow') }}
        </button>
        <button
          type="submit"
          data-testid="unlock-submit"
          class="unlock-modal__btn unlock-modal__btn--primary"
          :disabled="busy"
        >
          {{ t(busy ? 'encryption.unlocking' : 'encryption.unlock') }}
        </button>
      </div>
    </form>
  </BaseModal>
</template>

<style scoped>
.unlock-modal {
  position: relative;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
}

/* Shared by every control */
.unlock-modal__input,
.unlock-modal__toggle,
.unlock-modal__link,
.unlock-modal__btn {
  min-height: 44px;
  font: inherit;
  color: inherit;
  border: none;
  border-radius: var(--radius-md);
}

.unlock-modal__toggle,
.unlock-modal__link,
.unlock-modal__btn {
  cursor: pointer;
}

.unlock-modal :focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--color-focus-ring);
}

.unlock-modal :disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.unlock-modal__header {
  margin-bottom: var(--space-5);
  text-align: center;
}

.unlock-modal__title {
  margin: 0 0 var(--space-2);
  font-size: var(--text-lg);
  font-weight: 600;
}

.unlock-modal__subtitle {
  margin: 0;
  line-height: 1.5;
  color: var(--color-text-secondary);
}

.unlock-modal__label {
  display: block;
  margin-bottom: var(--space-2);
  font-weight: 500;
}

.unlock-modal__field {
  display: flex;
  gap: var(--space-2);
}

.unlock-modal__input {
  flex: 1;
  min-width: 0;
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border-strong);
}

.unlock-modal__toggle {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 44px;
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border);
}

.unlock-modal__error {
  padding: var(--space-3);
  margin: var(--space-3) 0 0;
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
  border-inline-start: 3px solid var(--color-error);
  border-radius: var(--radius-md);
}

.unlock-modal__link {
  padding: 0;
  text-decoration: underline;
  background: none;
}

.unlock-modal__actions {
  display: flex;
  gap: var(--space-3);
  justify-content: flex-end;
  margin-top: var(--space-3);
  padding-top: var(--space-4);
  border-top: 1px solid var(--color-border);
}

.unlock-modal__btn {
  padding: var(--space-2) var(--space-4);
  font-weight: 600;
  transition: background var(--transition-fast);
}

.unlock-modal__btn--secondary {
  background: var(--color-surface-sunken);
}

.unlock-modal__btn--secondary:hover:not(:disabled) {
  background: var(--color-hover);
}

/* --color-accent is under 4.5:1 with this text in the light theme */
.unlock-modal__btn--primary {
  color: var(--color-text-inverse);
  background: var(--color-accent-hover);
}

.unlock-modal__btn--primary:hover:not(:disabled) {
  background: var(--color-accent-active);
}
</style>
