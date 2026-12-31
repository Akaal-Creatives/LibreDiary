<script setup lang="ts">
/** This version of the app cannot use the stored keys. Only an update helps, so it cannot close. */
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import BaseModal from '@/components/ui/BaseModal.vue';
import { updateApp, updateRequired } from '@/services/client-version';

const { t } = useI18n();
const busy = ref(false);

async function update() {
  if (busy.value) return;
  busy.value = true;
  // It ends with a reload of the page
  await updateApp();
}
</script>

<template>
  <BaseModal
    :open="updateRequired"
    :close-on-backdrop="false"
    :close-on-escape="false"
    aria-labelledby="update-required-title"
  >
    <div class="passphrase-modal" :aria-busy="busy">
      <div class="passphrase-modal__header">
        <h2 id="update-required-title" class="passphrase-modal__title">
          {{ t('updateApp.title') }}
        </h2>
        <p class="passphrase-modal__subtitle">{{ t('updateApp.body') }}</p>
      </div>
      <div class="passphrase-modal__actions">
        <!-- Not disabled while busy: it must keep the focus -->
        <button
          type="button"
          class="passphrase-modal__btn passphrase-modal__btn--primary"
          :aria-disabled="busy"
          @click="update"
        >
          {{ t(busy ? 'updateApp.updating' : 'updateApp.action') }}
        </button>
      </div>
    </div>
  </BaseModal>
</template>

<style scoped src="./passphrase-modal.css"></style>
