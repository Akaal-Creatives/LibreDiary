<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import BaseModal from '@/components/ui/BaseModal.vue';
import { useEncryption } from '@/composables/useEncryption';
import { startKeyUpgrade } from '@/composables/keyUpgrade';
import { useToast } from '@/composables/useToast';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { ApiError } from '@/services/api';
import { updateRequired } from '@/services/client-version';
import { useAuthStore } from '@/stores/auth';

type UnlockError = 'errorEmpty' | 'errorWrong' | 'errorNetwork' | 'errorFailed';

/** The passphrase was right, and there is still no key for the workspace */
const KEY_ERRORS = {
  noShare: 'errorNoAccess',
  notOpened: 'errorKeyShare',
  unread: 'errorFailed',
  locked: 'errorFailed',
} as const;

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
    // In the background: a slow or failed upgrade must not hold up the unlock
    startKeyUpgrade();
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
  const result = await encryption.readWorkspaceKey(orgId);
  // The user moved to another workspace meanwhile
  if (authStore.currentOrganizationId !== orgId) return;
  if (result.kind === 'key') {
    completeUnlock();
  } else {
    toast.error(t(`encryption.${KEY_ERRORS[result.kind]}`));
    dismiss();
  }
}

function leave() {
  if (!busy.value) dismiss();
}
</script>

<template>
  <BaseModal
    :open="open && !updateRequired"
    :close-on-backdrop="false"
    aria-labelledby="unlock-modal-title"
    @close="leave"
  >
    <form class="passphrase-modal" novalidate :aria-busy="busy" @submit.prevent="submit">
      <div class="passphrase-modal__header">
        <h2 id="unlock-modal-title" class="passphrase-modal__title">
          {{ t('encryption.unlockTitle') }}
        </h2>
        <p class="passphrase-modal__subtitle">{{ t('encryption.unlockBody') }}</p>
      </div>

      <label for="unlock-passphrase" class="passphrase-modal__label">
        {{ t('encryption.passphraseLabel') }}
      </label>
      <div class="passphrase-modal__field">
        <input
          id="unlock-passphrase"
          ref="field"
          v-model="passphrase"
          data-testid="unlock-passphrase"
          class="passphrase-modal__input"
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
          class="passphrase-modal__toggle"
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
      <p v-if="error" id="unlock-error" class="passphrase-modal__error" role="alert">
        {{ t(`encryption.${error}`) }}
      </p>

      <button
        type="button"
        data-testid="unlock-forgot"
        class="passphrase-modal__link"
        :disabled="busy"
        @click="emit('forgot')"
      >
        {{ t('encryption.forgotPassphrase') }}
      </button>

      <div class="passphrase-modal__actions">
        <button
          type="button"
          data-testid="unlock-not-now"
          class="passphrase-modal__btn passphrase-modal__btn--secondary"
          :disabled="busy"
          @click="leave"
        >
          {{ t('encryption.notNow') }}
        </button>
        <button
          type="submit"
          data-testid="unlock-submit"
          class="passphrase-modal__btn passphrase-modal__btn--primary"
          :disabled="busy"
        >
          {{ t(busy ? 'encryption.unlocking' : 'encryption.unlock') }}
        </button>
      </div>
    </form>
  </BaseModal>
</template>

<style scoped src="./passphrase-modal.css"></style>
