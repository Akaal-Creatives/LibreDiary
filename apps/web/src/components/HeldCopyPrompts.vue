<script setup lang="ts">
/**
 * Everything that a live page asks about text that is not in it: held copies from this device
 * and text that an outside client sent, each as a notice with the compare screen. A member who
 * can only read the page sees that the copy of this device is safe.
 */
import CopyPrompt from './CopyPrompt.vue';
import HeldCopyViewOnly from './HeldCopyViewOnly.vue';
import type { HeldPromptModel, ViewOnlyCopy } from '@/composables/useHeldCopies';
import type { BlockEntry } from '@/services/content-merge';

defineProps<{
  pageId: string;
  prompts: HeldPromptModel[];
  viewOnly: ViewOnlyCopy[];
  /** The text of the page as it is now, as blocks. */
  pageNow: () => BlockEntry[];
}>();
</script>

<template>
  <HeldCopyViewOnly :copies="viewOnly" />
  <CopyPrompt
    v-for="prompt in prompts"
    :key="`${pageId}-${prompt.id}`"
    :banner-text="prompt.bannerText"
    :copy-label="prompt.copyLabel"
    :copy="prompt.copy"
    :notes="prompt.notes"
    :omit-shortcut="prompt.omitShortcut"
    :page-label="prompt.pageLabel"
    :page-now="prompt.pageNow ?? pageNow"
    :apply="prompt.apply"
  />
</template>
