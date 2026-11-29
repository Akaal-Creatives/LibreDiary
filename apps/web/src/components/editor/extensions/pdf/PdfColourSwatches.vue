<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { PDF_HIGHLIGHT_COLOURS } from '@librediary/shared';
import type { PdfHighlightColour } from '@librediary/shared';

defineProps<{ selected?: PdfHighlightColour }>();
const emit = defineEmits<{ pick: [colour: PdfHighlightColour] }>();
const { t } = useI18n();
</script>

<template>
  <div class="pdf-swatches" role="group" :aria-label="t('pdfBlock.highlightColour')">
    <button
      v-for="colour in PDF_HIGHLIGHT_COLOURS"
      :key="colour"
      type="button"
      class="pdf-swatch"
      :style="{ '--swatch': `var(--color-pdf-highlight-${colour})` }"
      :aria-label="t('pdfBlock.highlightIn', { colour: t(`pdfBlock.colours.${colour}`) })"
      :aria-pressed="selected === undefined ? undefined : selected === colour"
      :data-colour="colour"
      @mousedown.prevent
      @click="emit('pick', colour)"
    />
  </div>
</template>

<style scoped>
.pdf-swatches {
  display: flex;
  gap: var(--space-1);
}

.pdf-swatch {
  width: 28px;
  height: 28px;
  padding: 0;
  background: var(--swatch);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-full);
  cursor: pointer;
}

.pdf-swatch[aria-pressed='true'] {
  border: 2px solid var(--color-text-primary);
}

.pdf-swatch:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}
</style>
