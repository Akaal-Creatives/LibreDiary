<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PdfHighlight } from '@librediary/shared';
import PdfColourSwatches from './PdfColourSwatches.vue';

/** Note, colour and delete for one highlight. Readers see the note only. */
const props = defineProps<{
  highlight: PdfHighlight;
  editable: boolean;
}>();

const emit = defineEmits<{
  update: [highlight: PdfHighlight];
  delete: [id: string];
  close: [];
}>();

const { t } = useI18n();
const note = ref(props.highlight.note);
const root = ref<HTMLElement | null>(null);

// Another client may change the note while this popover is open
watch(
  () => props.highlight.note,
  (value) => (note.value = value)
);

onMounted(() =>
  nextTick(() => root.value?.querySelector<HTMLElement>('textarea, button')?.focus())
);

function saveNote() {
  if (note.value !== props.highlight.note) emit('update', { ...props.highlight, note: note.value });
}
</script>

<template>
  <div
    ref="root"
    class="pdf-popover"
    role="dialog"
    :aria-label="t('pdfBlock.highlightLabel', { text: highlight.text })"
    @keydown.esc.stop="emit('close')"
  >
    <p class="pdf-popover__quote">{{ highlight.text }}</p>
    <template v-if="editable">
      <PdfColourSwatches
        :selected="highlight.colour"
        @pick="(colour) => emit('update', { ...highlight, colour })"
      />
      <label class="pdf-popover__field">
        <span>{{ t('pdfBlock.highlightNote') }}</span>
        <textarea v-model="note" rows="3" maxlength="5000" @blur="saveNote" />
      </label>
      <div class="pdf-popover__actions">
        <button type="button" class="btn-quiet" @click="emit('delete', highlight.id)">
          {{ t('pdfBlock.deleteHighlight') }}
        </button>
        <button type="button" class="btn-quiet" @click="(saveNote(), emit('close'))">
          {{ t('pdfBlock.done') }}
        </button>
      </div>
    </template>
    <template v-else>
      <p v-if="highlight.note" class="pdf-popover__note">{{ highlight.note }}</p>
      <div class="pdf-popover__actions">
        <button type="button" class="btn-quiet" @click="emit('close')">
          {{ t('pdfBlock.done') }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pdf-popover {
  position: absolute;
  z-index: 12;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: min(18rem, 90%);
  padding: var(--space-3);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
}

.pdf-popover__quote {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}

.pdf-popover__note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  white-space: pre-wrap;
}

.pdf-popover__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

.pdf-popover__field textarea {
  padding: var(--space-2);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  resize: vertical;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.pdf-popover__field textarea:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.pdf-popover__actions {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
}
</style>
