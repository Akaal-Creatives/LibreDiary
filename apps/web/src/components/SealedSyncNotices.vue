<script setup lang="ts">
/** What a member must know about the sync of an end-to-end encrypted page. */
import { useI18n } from 'vue-i18n';
import NoticeCard from '@/components/NoticeCard.vue';
import type { SaveProblem } from '@/composables/useSealedSync';

defineProps<{
  /** Edits do not reach the server any more. It stays on the page until the page is left. */
  saveProblem: SaveProblem | null;
  /** A part of the page could not be read. */
  unreadable: boolean;
  /** This device has a copy of the page that is not used. */
  unusedCopy: boolean;
}>();

const { t } = useI18n();

const MESSAGES = {
  'too-large': 'sealedSync.tooLarge',
  'page-full': 'sealedSync.pageFull',
  refused: 'sealedSync.refused',
} as const satisfies Record<SaveProblem, string>;
</script>

<template>
  <div v-if="saveProblem" class="not-saved" role="alert" data-test="not-saved">
    <strong>{{ t('sealedSync.notSaved') }}</strong>
    <p>{{ t(MESSAGES[saveProblem]) }}</p>
  </div>
  <NoticeCard v-if="unusedCopy" data-test="unused-copy">
    <p>{{ t('sealedSync.unusedCopy') }}</p>
  </NoticeCard>
  <NoticeCard v-if="unreadable" data-test="unreadable-part">
    <p>{{ t('sealedSync.unreadable') }}</p>
  </NoticeCard>
</template>

<style scoped>
.not-saved {
  padding: var(--space-4);
  margin: 0 var(--space-4) var(--space-4);
  font-size: var(--text-base);
  color: var(--color-text-primary);
  background: var(--color-warning-subtle);
  border: 2px solid var(--color-error);
  border-radius: var(--radius-md);
}

.not-saved p {
  margin: var(--space-2) 0 0;
}
</style>
