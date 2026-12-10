<script setup lang="ts">
/**
 * The copies that this device holds for pages that are live, and the edits that never reached
 * the server. The member finds them here without opening each page. Each one is dealt with on
 * its own page, where it is compared with the page.
 */
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAuthStore, usePagesStore } from '@/stores';
import { listHeld, type HeldEntry } from '@/services/held-index';
import { isAdoptionOff } from '@/services/page-adoption';

const { t, locale } = useI18n();
const authStore = useAuthStore();
const pagesStore = usePagesStore();
const entries = ref<HeldEntry[]>([]);
const failed = ref(false);

onMounted(async () => {
  const userId = authStore.user?.id;
  if (!userId) return;
  try {
    entries.value = await listHeld(userId);
  } catch (error) {
    console.warn('Failed to list the copies on this device:', error);
    failed.value = true;
  }
});

const nameOf = (entry: HeldEntry) =>
  entry.orgId === authStore.currentOrganizationId
    ? (pagesStore.pages.get(entry.pageId)?.title ?? t('heldCopy.unnamedPage'))
    : t('heldCopy.unnamedPage');

const dateOf = (entry: HeldEntry) =>
  entry.at > 0
    ? new Intl.DateTimeFormat(locale.value, { dateStyle: 'long' }).format(new Date(entry.at))
    : '';

/** A page in another workspace cannot be opened from here. */
const canOpen = (entry: HeldEntry) => entry.orgId === authStore.currentOrganizationId;
</script>

<template>
  <!-- Nothing to list, or live sync is off: the list and its words stay hidden -->
  <div v-if="entries.length > 0 && !isAdoptionOff()" class="held-copies" data-test="held-copies">
    <h3 id="held-copies-heading" class="held-title">{{ t('heldCopy.listTitle') }}</h3>
    <p class="form-hint">{{ t('heldCopy.listIntro') }}</p>
    <ul class="held-list" aria-labelledby="held-copies-heading">
      <li
        v-for="entry in entries"
        :key="`${entry.kind}-${entry.orgId}-${entry.pageId}-${entry.at}`"
      >
        <strong>{{ nameOf(entry) }}</strong>
        <span>
          {{ entry.kind === 'copy' ? t('heldCopy.kindCopy') : t('heldCopy.kindDraft') }}
          <template v-if="dateOf(entry)">, {{ dateOf(entry) }}</template>
        </span>
        <router-link v-if="canOpen(entry)" :to="{ name: 'page', params: { pageId: entry.pageId } }">
          {{ t('heldCopy.listOpen') }}
        </router-link>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.held-copies {
  margin-top: var(--space-6);
}

.held-title {
  margin: 0 0 var(--space-2);
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--color-text-primary);
}

.held-list {
  padding: 0;
  margin: var(--space-2) 0 0;
  list-style: none;
}

.held-list li {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: baseline;
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border);
  color: var(--color-text-secondary);
}

.held-list a {
  color: var(--color-accent-text);
}

.held-list a:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
