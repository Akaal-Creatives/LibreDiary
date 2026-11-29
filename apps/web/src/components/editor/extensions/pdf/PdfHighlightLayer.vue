<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { PdfHighlight } from '@librediary/shared';
import type { PageRect } from './PdfTextLayer.vue';

/**
 * The drawn highlights of one page, under the text layer. Mouse clicks reach
 * the text layer above and come back as a point; each highlight is also a
 * button, so the keyboard can open it.
 */
defineProps<{
  boxes: Array<{ highlight: PdfHighlight; rects: PageRect[] }>;
}>();
const emit = defineEmits<{ open: [id: string] }>();
const { t } = useI18n();

const pct = (n: number) => `${n * 100}%`;
</script>

<template>
  <div class="pdf-highlights">
    <button
      v-for="box in boxes"
      :key="box.highlight.id"
      type="button"
      class="pdf-highlight"
      :data-highlight="box.highlight.id"
      :style="{ '--highlight': `var(--color-pdf-highlight-${box.highlight.colour})` }"
      :aria-label="t('pdfBlock.highlightLabel', { text: box.highlight.text })"
      @click="emit('open', box.highlight.id)"
    >
      <span
        v-for="(rect, i) in box.rects"
        :key="i"
        class="pdf-highlight__rect"
        :style="{
          left: pct(rect.left),
          top: pct(rect.top),
          width: pct(rect.width),
          height: pct(rect.height),
        }"
      />
    </button>
  </div>
</template>

<style scoped>
.pdf-highlights {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.pdf-highlight {
  position: absolute;
  inset: 0;
  padding: 0;
  background: none;
  border: 0;
  pointer-events: none;
}

.pdf-highlight__rect {
  position: absolute;
  background: var(--highlight);
  opacity: var(--pdf-highlight-opacity);
  mix-blend-mode: multiply;
}

.pdf-highlight:focus-visible .pdf-highlight__rect {
  outline: 2px solid var(--color-focus-ring);
}
</style>
