<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAuthStore } from '@/stores';
import { pagesService, type SavedCopiesSummary } from '@/services/pages.service';
import { useToast } from '@/composables';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

const { t, locale } = useI18n();
const authStore = useAuthStore();
const toast = useToast();

const summary = ref<SavedCopiesSummary | null>(null);
const loading = ref(true);
const loadError = ref(false);
const cutoffDay = ref('');
const confirming = ref(false);
const deleting = ref(false);

/** Today in the browser's zone, as the date field writes it: the latest day it accepts. */
function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
const maxDay = today();

/** The start of the chosen day in the browser's zone, sent as an ISO 8601 UTC time. */
const cutoff = computed(() => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoffDay.value) || cutoffDay.value > maxDay) return null;
  const start = new Date(`${cutoffDay.value}T00:00:00`);
  return Number.isNaN(start.getTime()) ? null : start;
});

const shownDate = computed(() =>
  cutoff.value ? cutoff.value.toLocaleDateString(locale.value, { dateStyle: 'long' }) : ''
);

function formatBytes(bytes: number): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return new Intl.NumberFormat(locale.value, {
    style: 'unit',
    unit: units[unit],
    unitDisplay: 'short',
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

async function load() {
  const orgId = authStore.currentOrganizationId;
  if (!orgId) return;
  loading.value = true;
  loadError.value = false;
  try {
    summary.value = await pagesService.getSavedCopiesSummary(orgId);
  } catch {
    loadError.value = true;
  } finally {
    loading.value = false;
  }
}

async function confirmDelete() {
  confirming.value = false;
  const orgId = authStore.currentOrganizationId;
  if (!orgId || !cutoff.value) return;
  deleting.value = true;
  try {
    const { deleted } = await pagesService.deleteSavedCopiesBefore(
      orgId,
      cutoff.value.toISOString()
    );
    toast.success(t('savedCopiesAdmin.deleted', { count: deleted }, deleted));
    cutoffDay.value = '';
    await load();
  } catch {
    toast.error(t('savedCopiesAdmin.failedToDelete'));
  } finally {
    deleting.value = false;
  }
}

watch(() => authStore.currentOrganizationId, load, { immediate: true });
</script>

<template>
  <div class="saved-copies-page">
    <div class="page-header">
      <h1 class="page-title">{{ $t('savedCopiesAdmin.title') }}</h1>
      <p class="page-subtitle">{{ $t('savedCopiesAdmin.intro') }}</p>
    </div>

    <div v-if="loading" class="loading-state" role="status">
      <div class="loading-spinner" aria-hidden="true"></div>
      <p>{{ $t('common.loading') }}</p>
    </div>

    <div v-else-if="loadError" class="alert alert-error" role="alert" data-test="load-error">
      {{ $t('savedCopiesAdmin.failedToLoad') }}
    </div>

    <template v-else-if="summary">
      <dl class="figures">
        <div class="figure">
          <dt>{{ $t('savedCopiesAdmin.count') }}</dt>
          <dd data-test="copy-count">{{ summary.count.toLocaleString(locale) }}</dd>
        </div>
        <div class="figure">
          <dt>{{ $t('savedCopiesAdmin.size') }}</dt>
          <dd data-test="copy-size">{{ formatBytes(summary.totalBytes) }}</dd>
        </div>
      </dl>

      <section class="card" aria-labelledby="waiting-title">
        <h2 id="waiting-title" class="card-title">{{ $t('savedCopiesAdmin.waitingTitle') }}</h2>
        <p class="card-text">{{ $t('savedCopiesAdmin.waitingIntro') }}</p>
        <ul v-if="summary.waitingPages.length" class="waiting-list" data-test="waiting-pages">
          <li v-for="page in summary.waitingPages" :key="page.id">
            <RouterLink :to="{ name: 'page', params: { pageId: page.id } }" class="waiting-link">
              {{ page.title || $t('pages.untitled') }}
            </RouterLink>
          </li>
        </ul>
        <p v-else class="card-text muted" data-test="no-waiting">
          {{ $t('savedCopiesAdmin.waitingNone') }}
        </p>
      </section>

      <section class="card" aria-labelledby="delete-title">
        <h2 id="delete-title" class="card-title">{{ $t('savedCopiesAdmin.deleteTitle') }}</h2>
        <p class="card-text">{{ $t('savedCopiesAdmin.deleteIntro') }}</p>
        <form class="delete-form" @submit.prevent="confirming = true">
          <label for="saved-copies-cutoff" class="field-label">
            {{ $t('savedCopiesAdmin.dateLabel') }}
          </label>
          <div class="delete-row">
            <input
              id="saved-copies-cutoff"
              v-model="cutoffDay"
              type="date"
              class="date-input"
              :max="maxDay"
              required
              data-test="cutoff"
            />
            <button
              type="submit"
              class="btn btn-danger"
              :disabled="!cutoff || deleting || summary.count === 0"
              data-test="delete"
            >
              {{ $t('savedCopiesAdmin.deleteButton') }}
            </button>
          </div>
        </form>
      </section>
    </template>

    <ConfirmDialog
      :open="confirming"
      :title="$t('savedCopiesAdmin.confirmTitle')"
      :message="$t('savedCopiesAdmin.confirmMessage', { date: shownDate })"
      :confirm-text="$t('savedCopiesAdmin.confirmButton')"
      variant="destructive"
      @confirm="confirmDelete"
      @cancel="confirming = false"
    />
  </div>
</template>

<style scoped>
.saved-copies-page {
  max-width: 720px;
  margin: 0 auto;
  padding: var(--space-6) 0;
}

.page-header {
  margin-bottom: var(--space-6);
}

.page-title {
  margin: 0 0 var(--space-2);
  font-size: var(--text-2xl);
  font-weight: 600;
  color: var(--color-text-primary);
}

.page-subtitle {
  margin: 0;
  color: var(--color-text-secondary);
}

.loading-state {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  align-items: center;
  padding: var(--space-16) 0;
  color: var(--color-text-secondary);
}

.loading-spinner {
  width: 32px;
  height: 32px;
  border: 3px solid var(--color-border);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .loading-spinner {
    animation: none;
  }
}

.alert {
  padding: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
  border-radius: var(--radius-md);
}

.alert-error {
  color: var(--color-error-solid);
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
}

.figures {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
  margin: 0 0 var(--space-4);
}

.figure {
  padding: var(--space-4);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
}

.figure dt {
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.figure dd {
  margin: var(--space-1) 0 0;
  font-size: var(--text-2xl);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-primary);
}

.card {
  padding: var(--space-4);
  margin-bottom: var(--space-4);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
}

.card-title {
  margin: 0 0 var(--space-2);
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--color-text-primary);
}

.card-text {
  margin: 0 0 var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.muted {
  margin-bottom: 0;
}

.waiting-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: 0;
  margin: 0;
  list-style: none;
}

.waiting-link {
  display: inline-block;
  padding: var(--space-1) 0;
  color: var(--color-accent-text);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.waiting-link:focus-visible,
.date-input:focus-visible,
.btn:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.field-label {
  display: block;
  margin-bottom: var(--space-2);
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
}

.delete-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  align-items: center;
}

.date-input {
  min-height: 2.5rem;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-background);
  border: 1px solid var(--color-border-input);
  border-radius: var(--radius-md);
}

.btn {
  min-height: 2.5rem;
  padding: var(--space-2) var(--space-4);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  cursor: pointer;
  border: none;
  border-radius: var(--radius-md);
  transition: background var(--transition-fast);
}

.btn:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.btn-danger {
  color: var(--color-text-inverse);
  background: var(--color-error-solid);
}

.btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-error-solid) 85%, var(--color-text-primary));
}
</style>
