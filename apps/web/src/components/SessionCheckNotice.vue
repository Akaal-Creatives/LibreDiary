<script setup lang="ts">
/** The server did not say yet whether the session is valid. The auth store checks again. */
import { useI18n } from 'vue-i18n';
import NoticeCard from './NoticeCard.vue';
import { useAuthStore } from '@/stores/auth';

const { t } = useI18n();
const authStore = useAuthStore();
</script>

<template>
  <div class="session-check" data-test="session-check">
    <NoticeCard>
      <p>{{ t('auth.sessionUnknown') }}</p>
      <template #actions>
        <button
          type="button"
          class="notice-button"
          :disabled="authStore.loading"
          @click="authStore.checkSessionNow()"
        >
          {{ t('common.tryAgain') }}
        </button>
      </template>
    </NoticeCard>
  </div>
</template>

<style scoped>
.session-check {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: grid;
  place-items: center;
  background: var(--color-background);
}
</style>
