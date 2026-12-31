<script setup lang="ts">
/** The fingerprint of the user's own keys, for an admin to compare before a grant. */
import { onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import KeyFingerprint from '@/components/KeyFingerprint.vue';
import { OtherKeyError, ownFingerprint } from '@/composables/keySharing';
import { KeysClearedError, useEncryption } from '@/composables/useEncryption';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';

const { t } = useI18n();
const { checkStatus, isSetUp, isUnlocked } = useEncryption();
const { request } = useUnlockPrompt();

const fingerprint = ref('');
const problem = ref<'ownMismatch' | 'ownUnread' | null>(null);

async function readFingerprint() {
  fingerprint.value = '';
  problem.value = null;
  if (!isUnlocked.value) return;
  try {
    const digits = await ownFingerprint();
    if (isUnlocked.value) fingerprint.value = digits;
  } catch (error) {
    if (error instanceof KeysClearedError) return;
    if (error instanceof OtherKeyError) {
      problem.value = 'ownMismatch';
      return;
    }
    console.error('Failed to read the key fingerprint:', error);
    problem.value = 'ownUnread';
  }
}

watch(isUnlocked, readFingerprint, { immediate: true });

onMounted(async () => {
  try {
    if (!isSetUp.value) await checkStatus();
  } catch (error) {
    // The section stays away: nothing says that this user has keys
    console.error('Failed to read the encryption status:', error);
  }
});
</script>

<template>
  <section v-if="isSetUp" class="settings-section" aria-labelledby="account-key-heading">
    <div class="section-header">
      <div class="section-icon">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="7" cy="13" r="3.5" stroke="currentColor" stroke-width="1.5" />
          <path
            d="M9.5 10.5L16 4M13.5 6.5L15.5 8.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
          />
        </svg>
      </div>
      <h2 id="account-key-heading" class="section-title">{{ t('keyShares.ownTitle') }}</h2>
    </div>

    <div class="section-content">
      <KeyFingerprint
        v-if="fingerprint"
        :fingerprint="fingerprint"
        :how-to="t('keyShares.ownCompare')"
      />
      <p v-else-if="problem" class="key-error" role="alert">{{ t(`keyShares.${problem}`) }}</p>
      <div v-else-if="!isUnlocked" class="key-locked">
        <p class="key-hint">{{ t('keyShares.ownLocked') }}</p>
        <button type="button" class="key-button" data-testid="fingerprint-unlock" @click="request">
          {{ t('encryption.unlock') }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped src="./settings-section.css"></style>

<style scoped>
.key-locked {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  align-items: center;
  justify-content: space-between;
}

.key-hint,
.key-error {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}

.key-error {
  padding: var(--space-3);
  color: var(--color-text-primary);
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
  border-inline-start: 3px solid var(--color-error);
  border-radius: var(--radius-md);
}

.key-button {
  min-height: 44px;
  padding: var(--space-2) var(--space-4);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
  cursor: pointer;
  background: var(--color-surface);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
}

.key-button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
