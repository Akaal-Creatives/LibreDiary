<script setup lang="ts">
import { useI18n } from 'vue-i18n';

defineProps<{
  /** The session expired: local edits are kept, the user must sign in again. */
  sessionExpired: boolean;
  connectionError: string | null;
}>();

const emit = defineEmits<{ signIn: [] }>();

const { t } = useI18n();
</script>

<template>
  <div v-if="sessionExpired" class="connection-error session-expired" role="alert">
    <span>{{ t('offline.sessionExpired') }}</span>
    <button type="button" class="session-sign-in" @click="emit('signIn')">
      {{ t('offline.signIn') }}
    </button>
  </div>
  <div v-else-if="connectionError" class="connection-error">
    <span>{{ t('canvas.connectionError', { error: connectionError }) }}</span>
  </div>
</template>

<style scoped>
.connection-error {
  padding: var(--space-3) var(--space-4);
  margin: 0 var(--space-4) var(--space-4);
  font-size: var(--text-sm);
  color: var(--color-warning);
  background: var(--color-warning-subtle);
  border-radius: var(--radius-md);
}

.session-expired {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  justify-content: space-between;
}

.session-sign-in {
  padding: var(--space-2) var(--space-4);
  font: inherit;
  font-weight: 500;
  color: var(--color-on-accent);
  cursor: pointer;
  background: var(--color-accent-solid);
  border: none;
  border-radius: var(--radius-md);
}

.session-sign-in:hover {
  background: var(--color-accent-solid-hover);
}
</style>
