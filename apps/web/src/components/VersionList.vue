<script setup lang="ts">
/** The versions of a page, newest first. */
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PageVersion } from '@/services';

const props = defineProps<{
  versions: PageVersion[];
  /** The entry to focus: the one a preview was opened from. */
  focusId: string | null;
}>();

const emit = defineEmits<{ select: [version: PageVersion] }>();

const { t } = useI18n();

const list = ref<HTMLElement | null>(null);

onMounted(() => {
  const index = props.versions.findIndex((version) => version.id === props.focusId);
  if (index >= 0) list.value?.querySelectorAll('button')[index]?.focus();
});

function formatDate(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays === 0) {
    return `${t('time.today')} at ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  } else if (diffDays === 1) {
    return `${t('time.yesterday')} at ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  } else if (diffDays < 7) {
    return t('time.daysAgo', { count: diffDays });
  } else {
    return date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
    });
  }
}
</script>

<template>
  <div ref="list" class="modal-body">
    <ul class="version-list">
      <li v-for="version in versions" :key="version.id">
        <button type="button" class="version-item" @click="emit('select', version)">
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
            <span v-if="!version.hasSavedText" class="version-note">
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
  </div>
</template>

<style scoped>
/* Body — scrollable version list */
.modal-body {
  max-height: 400px;
  padding: var(--space-4) var(--space-5);
  overflow-y: auto;
}

/* Version List */
.version-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 0;
  margin: 0;
  list-style: none;
}

.version-content,
.version-title,
.version-note {
  display: block;
}

.version-note {
  margin-top: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

.version-item {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  width: 100%;
  padding: var(--space-3) var(--space-4);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  background: var(--color-surface-sunken);
  border: 1px solid transparent;
  border-radius: var(--radius-lg);
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    box-shadow var(--transition-fast);
}

.version-item:hover {
  background: var(--color-surface-hover);
  border-color: var(--color-border);
  box-shadow: var(--shadow-xs);
}

.version-item:hover .version-action {
  color: var(--color-accent);
  opacity: 1;
}

.version-item:focus-visible {
  border-color: var(--color-accent);
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.version-badge {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 56px;
  height: 24px;
  padding: 0 var(--space-2);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-tertiary);
  background: var(--color-surface);
  border-radius: var(--radius-sm);
}

.version-content {
  flex: 1;
  min-width: 0;
}

.version-title {
  display: block;
  overflow: hidden;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.version-meta {
  display: flex;
  gap: var(--space-1);
  align-items: center;
  margin-top: 2px;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

.version-separator {
  opacity: 0.5;
}

.version-action {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  color: var(--color-text-tertiary);
  opacity: 0;
  transition: all var(--transition-fast);
}
</style>
