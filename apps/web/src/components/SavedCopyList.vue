<script setup lang="ts">
/** The saved copies of a page's text, under its versions in the history. */
import { useI18n } from 'vue-i18n';
import type { SavedCopySummary } from '@/services/pages.service';
import { savedCopyName } from '@/utils/savedCopyName';
import { formatHistoryDate } from '@/utils/historyDate';

defineProps<{
  /** The saved copies; null when they could not be loaded. */
  copies: SavedCopySummary[] | null;
}>();

const emit = defineEmits<{ selectCopy: [copy: SavedCopySummary] }>();

const { t } = useI18n();

/** Who made the copy, or null when no member did (an outside client, the server). */
function author(copy: SavedCopySummary): string | null {
  if (!copy.createdBy) return null;
  return copy.createdBy.name || t('savedCopies.unnamedMember');
}
</script>

<template>
  <h3 id="saved-copies-title" class="copies-title">{{ t('savedCopies.title') }}</h3>
  <p class="version-note">{{ t('savedCopies.intro') }}</p>
  <p v-if="copies === null" class="version-note" data-test="copies-failed">
    {{ t('savedCopies.failedToLoad') }}
  </p>
  <ul v-else class="version-list" aria-labelledby="saved-copies-title">
    <li v-for="copy in copies" :key="copy.id">
      <button
        type="button"
        class="version-item"
        :data-entry="copy.id"
        data-test="saved-copy"
        @click="emit('selectCopy', copy)"
      >
        <span class="version-content">
          <span class="version-title">{{ savedCopyName(copy, t) }}</span>
          <span class="version-meta">
            <template v-if="author(copy)">
              <span class="version-author">{{ author(copy) }}</span>
              <span class="version-separator" aria-hidden="true">·</span>
            </template>
            <span class="version-date">{{ formatHistoryDate(copy.createdAt, t) }}</span>
          </span>
        </span>
      </button>
    </li>
  </ul>
</template>

<style scoped src="./version-list.css"></style>

<style scoped>
.copies-title {
  margin: var(--space-5) 0 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-text-primary);
}

.copies-title + .version-note {
  margin-bottom: var(--space-3);
}
</style>
