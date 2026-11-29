<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { NodeViewWrapper } from '@tiptap/vue-3';
import * as Y from 'yjs';
import { pdfBlockAttrsSchema } from '@librediary/shared';
import { useAuthStore } from '@/stores/auth';
import { DEFAULT_TOOL_STATE } from '@/components/annotations/types';
import type { AnnotationToolState } from '@/components/annotations/types';
import PdfToolbar from './PdfToolbar.vue';
import PdfFilePicker from './PdfFilePicker.vue';
import PdfViewer from './PdfViewer.vue';
import PdfStateMessage from './PdfStateMessage.vue';
import { usePdfDocument } from './usePdfDocument';
import { usePdfCommentCounts } from './usePdfCommentCounts';
import { clampZoom, nextZoom } from './pdfLayout';
import { usePagePanels } from '@/composables/usePagePanels';

const props = defineProps<{
  node: { attrs: Record<string, unknown> };
  updateAttributes: (attrs: Record<string, unknown>) => void;
  editor: { isEditable: boolean };
  extension: { options: { ydoc?: Y.Doc | null; pageId?: string | null } };
}>();

const { t } = useI18n();
const authStore = useAuthStore();

// Node attrs come from the shared document, so parse them before use.
const attrs = computed(() => {
  const parsed = pdfBlockAttrsSchema.safeParse(props.node.attrs);
  return parsed.success ? parsed.data : { fileId: null, fileName: null };
});
const fileId = computed(() => attrs.value.fileId);
const fileName = computed(() => attrs.value.fileName ?? '');
const orgId = computed(() => authStore.currentOrganizationId);
const author = computed(() => authStore.user?.name || authStore.user?.email || '');
const pageId = props.extension.options.pageId ?? null;

// Annotations sync through the page's Y.Doc; without one they stay in this view.
const ydoc = props.extension.options.ydoc ?? new Y.Doc();

const { status, doc, pageBoxes, setPageBox, reload } = usePdfDocument(fileId, orgId);

const picking = ref(props.editor.isEditable && !fileId.value);
const annotating = ref(false);
const placingNote = ref(false);
const toolState = ref<AnnotationToolState>({ ...DEFAULT_TOOL_STATE });
const zoom = ref(1);
const exportFailed = ref(false);

const page = ref(1);
const viewer = ref<InstanceType<typeof PdfViewer> | null>(null);
const pageCount = computed(() => pageBoxes.value.length);
const toolbarReady = computed(() => status.value === 'ready' && !picking.value);
const canReplace = computed(() => !!fileId.value && !picking.value);

const { openPdfComments } = usePagePanels();
const commentCounts = usePdfCommentCounts({ pageId, orgId, fileId });

function openComments(pdfPage: number) {
  if (!fileId.value) return;
  openPdfComments({ fileId: fileId.value, fileName: fileName.value, pdfPage });
}

function setZoom(next: number) {
  zoom.value = clampZoom(next);
}

// A new file starts at fit width and not annotating; the viewer remounts at the top
watch(fileId, () => {
  zoom.value = 1;
  annotating.value = false;
  placingNote.value = false;
});

async function exportPage() {
  exportFailed.value = false;
  exportFailed.value = !(await viewer.value?.exportPage());
}

// ---- File choice ----

function pick(file: { id: string; name: string }) {
  props.updateAttributes({ fileId: file.id, fileName: file.name });
  picking.value = false;
}

function toggleAnnotate() {
  annotating.value = !annotating.value;
  placingNote.value = false;
  if (!annotating.value) toolState.value = { ...DEFAULT_TOOL_STATE };
}

function togglePlaceNote() {
  placingNote.value = !placingNote.value;
  if (placingNote.value && annotating.value) toggleAnnotate();
}
</script>

<template>
  <NodeViewWrapper class="pdf-block" data-drag-handle>
    <PdfToolbar
      :file-name="fileName"
      :ready="toolbarReady"
      :page="page"
      :page-count="pageCount"
      :zoom="zoom"
      :annotating="annotating"
      :editable="editor.isEditable"
      :has-file="canReplace"
      :placing-note="placingNote"
      :can-comment="toolbarReady && commentCounts !== null"
      @go-to-page="(n: number) => viewer?.goToPage(n)"
      @zoom-in="setZoom(nextZoom(zoom, 1))"
      @zoom-out="setZoom(nextZoom(zoom, -1))"
      @fit-width="setZoom(1)"
      @toggle-annotate="toggleAnnotate"
      @toggle-place-note="togglePlaceNote"
      @comment-on-page="openComments(page)"
      @export-page="exportPage"
      @replace="picking = true"
    />

    <PdfFilePicker
      v-if="picking && orgId"
      :org-id="orgId"
      :can-cancel="!!fileId"
      @pick="pick"
      @cancel="picking = false"
    />

    <template v-else>
      <PdfStateMessage :status="status" @retry="reload" />

      <PdfViewer
        v-if="status === 'ready' && doc && fileId"
        ref="viewer"
        v-model:tool-state="toolState"
        :doc="doc"
        :file-id="fileId"
        :file-name="fileName"
        :page-boxes="pageBoxes"
        :ydoc="ydoc"
        :annotating="annotating"
        :zoom="zoom"
        :editable="editor.isEditable"
        :placing-note="placingNote"
        :author="author"
        :comment-counts="commentCounts"
        @update:page="page = $event"
        @size="setPageBox"
        @note-placed="placingNote = false"
        @open-comments="openComments"
      />
      <p v-if="exportFailed" class="pdf-note" role="alert">{{ t('pdfBlock.exportFailed') }}</p>
    </template>
  </NodeViewWrapper>
</template>

<style scoped>
.pdf-block {
  width: 100%;
  margin: var(--space-2) 0;
  overflow: hidden;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.pdf-note {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}
</style>
