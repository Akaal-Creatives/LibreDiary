<script setup lang="ts">
/** The short form of a member's public keys, for two people to compare. */
import { useI18n } from 'vue-i18n';

defineProps<{
  fingerprint: string;
  /** One sentence: how to compare it */
  howTo: string;
}>();

const { t } = useI18n();
</script>

<template>
  <div class="fingerprint">
    <p class="fingerprint__label">{{ t('keyShares.fingerprint') }}</p>
    <!-- Digits in groups: left to right in every language -->
    <code class="fingerprint__digits" dir="ltr" data-testid="key-fingerprint">{{
      fingerprint
    }}</code>
    <p class="fingerprint__hint">{{ howTo }}</p>
    <p class="fingerprint__hint">{{ t('keyShares.changesOnce') }}</p>
  </div>
</template>

<style scoped>
.fingerprint__label {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
}

.fingerprint__digits {
  display: block;
  padding: var(--space-3);
  font-family: var(--font-mono);
  font-size: var(--text-base);
  line-height: var(--leading-relaxed);
  color: var(--color-text-primary);
  text-align: center;
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.fingerprint__hint {
  margin: var(--space-2) 0 0;
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
</style>
