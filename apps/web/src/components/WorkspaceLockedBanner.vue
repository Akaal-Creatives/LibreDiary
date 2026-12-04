<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';

const { t } = useI18n();
const { isLocked, needsSetup, open, request } = useUnlockPrompt();
</script>

<template>
  <!-- v-show, so that the dialog can return the focus to the button -->
  <div v-if="isLocked" v-show="!open" class="locked-banner" role="status">
    <span class="locked-banner__text">
      {{ t(needsSetup ? 'encryption.lockedBannerNoSetup' : 'encryption.lockedBanner') }}
    </span>
    <button v-if="!needsSetup" type="button" class="locked-banner__btn" @click="request">
      {{ t('encryption.unlock') }}
    </button>
  </div>
</template>

<style scoped>
.locked-banner {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  align-items: center;
  justify-content: center;
  padding: var(--space-2) var(--space-4);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.4;
  color: var(--color-warning-text);
  background: var(--color-warning-subtle);
  border-bottom: 1px solid var(--color-warning);
}

.locked-banner__btn {
  min-height: 44px;
  padding: var(--space-2) var(--space-4);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-text-primary);
  cursor: pointer;
  background: var(--color-surface);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
}

.locked-banner__btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--color-focus-ring);
}
</style>
