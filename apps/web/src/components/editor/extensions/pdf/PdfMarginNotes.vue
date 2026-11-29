<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type * as Y from 'yjs';
import { pdfMarginNoteSchema } from '@librediary/shared';
import type { PdfMarginNote } from '@librediary/shared';
import { useTargetedYMap } from '@/composables/useTargetedYMap';
import PdfNoteEditor from './PdfNoteEditor.vue';
import { newEntryId, pdfPageTarget } from './pdfEntries';

/**
 * Margin notes of one PDF page: an icon at the right edge of the page at the
 * note's height, which opens the note. In placing mode a click on the page
 * adds a note there.
 */
const props = defineProps<{
  ydoc: Y.Doc;
  fileId: string;
  pageNumber: number;
  editable: boolean;
  placing: boolean;
  author: string;
}>();

const emit = defineEmits<{ placed: [] }>();
const { t } = useI18n();

const {
  items: notes,
  set,
  update,
  remove,
} = useTargetedYMap<PdfMarginNote>({
  ydoc: props.ydoc,
  mapName: 'pdfMarginNotes',
  targetKey: pdfPageTarget(props.fileId, props.pageNumber),
  schema: pdfMarginNoteSchema,
});

/** Open notes on this client only; other people open their own. */
const open = ref(new Set<string>());
const numbered = computed(() =>
  [...notes.value].sort((a, b) => a.yPosition - b.yPosition).map((note, i) => ({ note, n: i + 1 }))
);

function toggle(id: string) {
  const next = new Set(open.value);
  if (!next.delete(id)) next.add(id);
  open.value = next;
}

function place(event: MouseEvent) {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  if (!(box.height > 0)) return;
  const yPosition = Math.min(1, Math.max(0, (event.clientY - box.top) / box.height));
  const note: PdfMarginNote = {
    id: newEntryId('note'),
    pageNumber: props.pageNumber,
    yPosition,
    content: '',
    createdBy: props.author,
    createdAt: new Date().toISOString(),
  };
  set(note);
  open.value = new Set([...open.value, note.id]);
  emit('placed');
}

function save(note: PdfMarginNote, content: string) {
  update({ ...note, content });
}

function deleteNote(id: string) {
  remove(id);
  const next = new Set(open.value);
  next.delete(id);
  open.value = next;
}
</script>

<template>
  <div class="pdf-notes">
    <div
      v-if="placing && editable"
      class="pdf-notes__placer"
      data-testid="pdf-note-placer"
      @click="place"
    />
    <div
      v-for="{ note, n } in numbered"
      :key="note.id"
      class="pdf-note"
      :style="{ top: `${note.yPosition * 100}%` }"
    >
      <button
        type="button"
        class="pdf-note__icon"
        :aria-expanded="open.has(note.id)"
        :aria-label="t('pdfBlock.marginNote', { n })"
        :data-note="note.id"
        @click="toggle(note.id)"
      >
        {{ n }}
      </button>
      <div v-if="open.has(note.id)" class="pdf-note__card">
        <PdfNoteEditor
          :content="note.content"
          :editable="editable"
          :label="t('pdfBlock.marginNote', { n })"
          @update="(html) => save(note, html)"
        />
        <div class="pdf-note__actions">
          <span class="pdf-note__author">{{ note.createdBy }}</span>
          <button v-if="editable" type="button" class="btn-quiet" @click="deleteNote(note.id)">
            {{ t('pdfBlock.deleteMarginNote') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pdf-notes {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.pdf-notes__placer {
  position: absolute;
  inset: 0;
  z-index: 11;
  cursor: crosshair;
  pointer-events: auto;
}

.pdf-note {
  position: absolute;
  right: var(--space-1);
  z-index: 11;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-1);
  transform: translateY(-50%);
  pointer-events: auto;
}

.pdf-note__icon {
  width: 28px;
  height: 28px;
  padding: 0;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-primary);
  background: var(--color-pdf-highlight-yellow);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm) var(--radius-sm) 0 var(--radius-sm);
  box-shadow: var(--shadow-sm);
  cursor: pointer;
}

.pdf-note__icon:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

.pdf-note__card {
  width: min(16rem, 70vw);
  padding: var(--space-2);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
}

.pdf-note__actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.pdf-note__author {
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}
</style>
