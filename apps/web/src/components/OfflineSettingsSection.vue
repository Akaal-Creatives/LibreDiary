<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useOfflineStore } from '@/stores';
import { CACHE_LIMIT_OPTIONS_MB, OfflineCacheFullError } from '@/services/offline-cache';
import { useToast } from '@/composables/useToast';
import HeldCopiesList from '@/components/HeldCopiesList.vue';

const MB = 1024 * 1024;

const { t } = useI18n();
const offlineStore = useOfflineStore();
const toast = useToast();
const saving = ref(false);

const limitBytes = computed(() => offlineStore.settings.cacheLimitBytes);
const options = computed(() =>
  CACHE_LIMIT_OPTIONS_MB.map((mb) => ({
    bytes: mb * MB,
    label: t('offline.sizeMb', { size: mb }),
    // The limit cannot go below the space the kept pages use.
    disabled: mb * MB < offlineStore.keptBytes,
  }))
);

function percent(bytes: number): number {
  return Math.min(100, (bytes / limitBytes.value) * 100);
}

/** The part of the bar that the kept pages leave free for the others. */
const otherPercent = computed(() =>
  Math.min(
    percent(offlineStore.usedBytes - offlineStore.keptBytes),
    100 - percent(offlineStore.keptBytes)
  )
);

function formatMb(bytes: number): string {
  return t('offline.sizeMb', { size: (bytes / MB).toFixed(1) });
}

onMounted(() => {
  offlineStore.refresh().catch((e: unknown) => {
    console.warn('Failed to read the offline pages:', e);
  });
});

async function changeLimit(event: Event) {
  const bytes = Number((event.target as HTMLSelectElement).value);
  saving.value = true;
  try {
    await offlineStore.updateCacheLimit(bytes);
  } catch (e) {
    console.error('Failed to change the offline storage limit:', e);
    toast.error(
      e instanceof OfflineCacheFullError ? t('offline.limitBelowKept') : t('offline.limitFailed')
    );
  } finally {
    saving.value = false;
  }
}

function changeAutoSync(event: Event) {
  offlineStore.updateAutoSync((event.target as HTMLInputElement).checked);
}
</script>

<template>
  <section class="settings-section" aria-labelledby="offline-heading">
    <div class="section-header">
      <div class="section-icon">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M10 3V12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          <path
            d="M6.5 8.5L10 12L13.5 8.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path d="M4 16H16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
      </div>
      <h2 id="offline-heading" class="section-title">{{ t('offline.settingsTitle') }}</h2>
    </div>

    <div class="section-content">
      <p class="form-hint">{{ t('offline.settingsDescription') }}</p>

      <div class="form-field">
        <label class="field-label" for="offline-limit">{{ t('offline.cacheLimit') }}</label>
        <select
          id="offline-limit"
          class="field-input"
          :value="limitBytes"
          :disabled="saving"
          aria-describedby="offline-usage"
          @change="changeLimit"
        >
          <option
            v-for="option in options"
            :key="option.bytes"
            :value="option.bytes"
            :disabled="option.disabled"
          >
            {{ option.label }}
          </option>
        </select>
        <div class="usage-meter" aria-hidden="true">
          <span class="usage-kept" :style="{ width: `${percent(offlineStore.keptBytes)}%` }" />
          <span class="usage-other" :style="{ width: `${otherPercent}%` }" />
        </div>
        <p id="offline-usage" class="usage-text">
          {{
            t('offline.cacheUsage', {
              used: formatMb(offlineStore.usedBytes),
              kept: formatMb(offlineStore.keptBytes),
            })
          }}
        </p>
        <p v-if="offlineStore.keptOverLimit" class="usage-warning" role="status">
          {{
            t('offline.keptOverLimit', {
              kept: formatMb(offlineStore.keptBytes),
              limit: formatMb(limitBytes),
            })
          }}
        </p>
      </div>

      <div class="toggle-field">
        <input
          id="offline-autosync"
          type="checkbox"
          class="toggle-input"
          :checked="offlineStore.settings.autoSync"
          aria-describedby="offline-autosync-hint"
          @change="changeAutoSync"
        />
        <div>
          <label class="toggle-label" for="offline-autosync">{{ t('offline.autoSync') }}</label>
          <p id="offline-autosync-hint" class="toggle-hint">{{ t('offline.autoSyncHint') }}</p>
        </div>
      </div>

      <HeldCopiesList />
    </div>
  </section>
</template>

<style scoped>
.settings-section {
  margin-bottom: var(--space-6);
  overflow: hidden;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
}

.section-header {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  padding: var(--space-5) var(--space-6);
  border-bottom: 1px solid var(--color-border-subtle);
}

.section-icon {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  color: var(--color-accent);
  background: var(--color-accent-subtle);
  border-radius: var(--radius-md);
}

.section-title {
  margin: 0;
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--color-text-primary);
}

.section-content {
  padding: var(--space-5) var(--space-6) var(--space-6);
}

.form-hint {
  margin: 0 0 var(--space-4);
  font-size: var(--text-xs);
  line-height: var(--leading-relaxed);
  color: var(--color-text-tertiary);
}

.form-field {
  margin-bottom: var(--space-5);
}

.field-label,
.toggle-label {
  display: block;
  margin-bottom: var(--space-2);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-secondary);
}

.field-input {
  width: 100%;
  padding: var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  outline: none;
}

.field-input:focus-visible {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-subtle);
}

/* Kept pages first, then the other cached pages, against the limit. */
.usage-meter {
  display: flex;
  height: var(--space-2);
  margin-top: var(--space-3);
  overflow: hidden;
  background: var(--color-border-subtle);
  border-radius: var(--radius-full);
}

.usage-kept {
  background: var(--color-accent);
}

.usage-other {
  background: var(--color-accent-subtle);
}

.usage-text,
.toggle-hint {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

.usage-warning {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  color: var(--color-warning-text);
}

.toggle-field {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
}

.toggle-input {
  width: var(--space-4);
  height: var(--space-4);
  margin-top: var(--space-1);
  accent-color: var(--color-accent);
}

.toggle-input:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.toggle-label {
  margin-bottom: 0;
}
</style>
