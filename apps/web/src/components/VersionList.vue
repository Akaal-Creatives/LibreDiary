<script setup lang="ts">
/** The versions of a page, newest first, and the saved copies of its text. */
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { CONTENT_FORMAT_ENVELOPE } from '@librediary/shared/utils';
import type { PageVersion } from '@/services';
import type { SavedCopySummary } from '@/services/pages.service';
import { formatHistoryDate } from '@/utils/historyDate';
import SavedCopyList from '@/components/SavedCopyList.vue';

const props = defineProps<{
  versions: PageVersion[];
  /** The saved copies; null when they could not be loaded. */
  copies: SavedCopySummary[] | null;
  /** The entry to focus: the one a preview was opened from. */
  focusId: string | null;
}>();

const emit = defineEmits<{
  select: [version: PageVersion];
  selectCopy: [copy: SavedCopySummary];
}>();

const { t } = useI18n();

const list = ref<HTMLElement | null>(null);

onMounted(() => {
  if (!props.focusId) return;
  const entry = list.value?.querySelector<HTMLElement>(
    `[data-entry="${CSS.escape(props.focusId)}"]`
  );
  entry?.focus();
});

const formatDate = (dateString: string) => formatHistoryDate(dateString, t);
</script>

<template>
  <div ref="list" class="modal-body">
    <ul class="version-list">
      <li v-for="version in versions" :key="version.id">
        <button
          type="button"
          class="version-item"
          :data-entry="version.id"
          @click="emit('select', version)"
        >
          <span class="version-badge">v{{ version.version }}</span>
          <span class="version-content">
            <span class="version-title">{{ version.title }}</span>
            <span class="version-meta">
              <span class="version-author">{{
                version.createdBy.name || version.createdBy.email
              }}</span>
              <span class="version-separator" aria-hidden="true">·</span>
              <span class="version-date">{{ formatDate(version.createdAt) }}</span>
            </span>
            <span v-if="version.beforeRestoreOf" class="version-note">
              {{ $t('versionHistory.beforeRestore') }}
            </span>
            <span
              v-if="!version.hasSavedText && version.yjsFormat !== CONTENT_FORMAT_ENVELOPE"
              class="version-note"
            >
              {{ $t('versionHistory.olderNote') }}
            </span>
          </span>
          <span class="version-action" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M6 12L10 8L6 4"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
        </button>
      </li>
    </ul>
    <SavedCopyList
      v-if="copies === null || copies.length > 0"
      :copies="copies"
      @select-copy="emit('selectCopy', $event)"
    />
  </div>
</template>

<style scoped src="./version-list.css"></style>

<style scoped>
/* Body — scrollable version list */
.modal-body {
  max-height: 400px;
  padding: var(--space-4) var(--space-5);
  overflow-y: auto;
}
</style>
