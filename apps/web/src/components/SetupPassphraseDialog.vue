<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import BaseModal from '@/components/ui/BaseModal.vue';
import RecoveryKeyModal from '@/components/RecoveryKeyModal.vue';
import { useEncryption } from '@/composables/useEncryption';
import { updateRequired } from '@/services/client-version';
import { useAuthStore } from '@/stores/auth';

const MIN_PASSPHRASE_LENGTH = 8;

type SetupError = 'errorShort' | 'errorMismatch' | 'errorAlreadySetUp' | 'errorSetup';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  /** Left without a set-up */
  close: [];
  /** Set up, and the user confirmed that the recovery key is stored */
  done: [];
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const encryption = useEncryption();

const passphrase = ref('');
const confirmation = ref('');
const busy = ref(false);
const error = ref<SetupError | null>(null);
/** Shown once. While it is set, only the confirmation closes the dialog. */
const recoveryKey = ref('');
const passphraseField = ref<HTMLInputElement>();
const confirmationField = ref<HTMLInputElement>();

function reset() {
  passphrase.value = '';
  confirmation.value = '';
  error.value = null;
}

watch(() => props.open, reset);

// The key belongs to the user who set it up
watch(
  () => authStore.user?.id,
  () => {
    reset();
    recoveryKey.value = '';
    if (props.open) emit('close');
  }
);

async function fail(reason: SetupError, field = passphraseField) {
  error.value = reason;
  await nextTick();
  field.value?.focus();
}

async function submit() {
  if (busy.value) return;
  error.value = null;
  if (passphrase.value.length < MIN_PASSPHRASE_LENGTH) return fail('errorShort');
  if (passphrase.value !== confirmation.value) return fail('errorMismatch', confirmationField);

  const userId = authStore.user?.id;
  busy.value = true;
  try {
    // A second set-up would replace the keys of another tab or device
    await encryption.checkStatus();
    if (encryption.isSetUp.value) return await fail('errorAlreadySetUp');
    const result = await encryption.setupEncryption(passphrase.value);
    // The session ended during the set-up: keep no key
    if (authStore.user?.id !== userId) {
      encryption.clearKeys();
      encryption.isSetUp.value = false;
      return;
    }
    reset();
    recoveryKey.value = result.recoveryKey;
  } catch (cause) {
    console.error('Failed to set up encryption:', cause);
    await fail('errorSetup');
  } finally {
    busy.value = false;
  }
}

function leave() {
  if (!busy.value) emit('close');
}

function finish() {
  recoveryKey.value = '';
  emit('done');
}
</script>

<template>
  <BaseModal
    :open="open && !recoveryKey && !updateRequired"
    :close-on-backdrop="false"
    aria-labelledby="setup-modal-title"
    @close="leave"
  >
    <form class="passphrase-modal" novalidate :aria-busy="busy" @submit.prevent="submit">
      <div class="passphrase-modal__header">
        <h2 id="setup-modal-title" class="passphrase-modal__title">
          {{ t('encryption.setupTitle') }}
        </h2>
        <p class="passphrase-modal__subtitle">{{ t('encryption.setupBody') }}</p>
      </div>

      <label for="setup-passphrase" class="passphrase-modal__label">
        {{ t('encryption.passphraseLabel') }}
      </label>
      <div class="passphrase-modal__field">
        <input
          id="setup-passphrase"
          ref="passphraseField"
          v-model="passphrase"
          data-testid="setup-passphrase"
          class="passphrase-modal__input"
          type="password"
          autocomplete="new-password"
          :readonly="busy"
          :aria-invalid="error === 'errorShort'"
          :aria-describedby="error ? 'setup-rule setup-error' : 'setup-rule'"
        />
      </div>
      <p id="setup-rule" class="passphrase-modal__hint">{{ t('encryption.setupRule') }}</p>

      <label for="setup-confirm" class="passphrase-modal__label">
        {{ t('encryption.confirmLabel') }}
      </label>
      <div class="passphrase-modal__field">
        <input
          id="setup-confirm"
          ref="confirmationField"
          v-model="confirmation"
          data-testid="setup-confirm"
          class="passphrase-modal__input"
          type="password"
          autocomplete="new-password"
          :readonly="busy"
          :aria-invalid="error === 'errorMismatch'"
          :aria-describedby="error ? 'setup-error' : undefined"
        />
      </div>
      <p v-if="error" id="setup-error" class="passphrase-modal__error" role="alert">
        {{ t(`encryption.${error}`) }}
      </p>

      <div class="passphrase-modal__actions">
        <button
          type="button"
          data-testid="setup-cancel"
          class="passphrase-modal__btn passphrase-modal__btn--secondary"
          :disabled="busy"
          @click="leave"
        >
          {{ t('common.cancel') }}
        </button>
        <button
          type="submit"
          data-testid="setup-submit"
          class="passphrase-modal__btn passphrase-modal__btn--primary"
          :disabled="busy"
        >
          {{ t(busy ? 'encryption.settingUp' : 'encryption.setupAction') }}
        </button>
      </div>
    </form>
  </BaseModal>

  <RecoveryKeyModal :open="!!recoveryKey" :recovery-key="recoveryKey" @confirmed="finish" />
</template>

<style scoped src="./passphrase-modal.css"></style>
