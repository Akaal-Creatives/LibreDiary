<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import { sanitiseNoteHtml } from './pdfEntries';

/** Rich text of one margin note: paragraphs, bold, italic and lists. */
const props = defineProps<{
  content: string;
  editable: boolean;
  label: string;
}>();

const emit = defineEmits<{ update: [html: string] }>();
const { t } = useI18n();

const SAVE_DELAY_MS = 400;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const editor = useEditor({
  content: sanitiseNoteHtml(props.content),
  editable: props.editable,
  extensions: [
    StarterKit.configure({
      heading: false,
      blockquote: false,
      codeBlock: false,
      horizontalRule: false,
      link: false,
      underline: false,
    }),
  ],
  editorProps: { attributes: { class: 'pdf-note-editor__content', 'aria-label': props.label } },
  onUpdate: ({ editor: e }) => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      emit('update', e.getHTML());
    }, SAVE_DELAY_MS);
  },
});

function flush() {
  if (!saveTimer || !editor.value) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  emit('update', editor.value.getHTML());
}

// Another client changed the note: show it, unless this user is typing in it
watch(
  () => props.content,
  (html) => {
    const e = editor.value;
    if (!e || e.isFocused || html === e.getHTML()) return;
    e.commands.setContent(sanitiseNoteHtml(html), { emitUpdate: false });
  }
);

watch(
  () => props.editable,
  (value) => editor.value?.setEditable(value)
);

onBeforeUnmount(() => {
  flush();
  editor.value?.destroy();
});
</script>

<template>
  <div class="pdf-note-editor">
    <div v-if="editable && editor" class="pdf-note-editor__marks" role="toolbar">
      <button
        type="button"
        class="btn-quiet"
        :aria-pressed="editor.isActive('bold')"
        :aria-label="t('pdfBlock.bold')"
        @mousedown.prevent
        @click="editor.chain().focus().toggleBold().run()"
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        class="btn-quiet"
        :aria-pressed="editor.isActive('italic')"
        :aria-label="t('pdfBlock.italic')"
        @mousedown.prevent
        @click="editor.chain().focus().toggleItalic().run()"
      >
        <em>I</em>
      </button>
      <button
        type="button"
        class="btn-quiet"
        :aria-pressed="editor.isActive('bulletList')"
        :aria-label="t('pdfBlock.bulletList')"
        @mousedown.prevent
        @click="editor.chain().focus().toggleBulletList().run()"
      >
        &bull;
      </button>
    </div>
    <EditorContent :editor="editor" @focusout="flush" />
  </div>
</template>

<style scoped>
.pdf-note-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.pdf-note-editor__marks {
  display: flex;
  gap: var(--space-1);
}

.pdf-note-editor :deep(.pdf-note-editor__content) {
  min-height: 3rem;
  max-height: 12rem;
  padding: var(--space-2);
  overflow: auto;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.pdf-note-editor :deep(.pdf-note-editor__content p) {
  margin: 0 0 var(--space-1);
}

.pdf-note-editor :deep(.pdf-note-editor__content:focus-visible) {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}
</style>
