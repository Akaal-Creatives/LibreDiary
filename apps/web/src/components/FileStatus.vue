<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { FileProblem } from '@/composables/useDecryptedFile';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';

/**
 * Why a file does not show, with the way to unlock when that helps. The banner of a locked
 * workspace does not show after encryption was turned off, but its files stay encrypted.
 */
const props = defineProps<{ status: 'loading' | FileProblem }>();

const { t } = useI18n();
const { needsSetup, request } = useUnlockPrompt();

/** Without a passphrase of their own, a member never got the key: there is nothing to unlock. */
const shown = computed(() =>
  props.status === 'locked' && needsSetup.value ? 'noKey' : props.status
);
</script>

<template>
  <span class="file-status">
    {{ t(`secureFiles.${shown}`) }}
    <button
      v-if="shown === 'locked'"
      type="button"
      class="file-status__unlock"
      data-testid="file-unlock"
      @click.stop="request"
    >
      {{ t('encryption.unlock') }}
    </button>
  </span>
</template>

<style scoped>
.file-status {
  display: inline-flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
  justify-content: center;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: center;
}

.file-status__unlock {
  padding: var(--space-1) var(--space-3);
  font: inherit;
  color: var(--color-text-primary);
  cursor: pointer;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.file-status__unlock:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
