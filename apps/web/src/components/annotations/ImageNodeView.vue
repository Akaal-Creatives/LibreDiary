<script setup lang="ts">
import { ref, computed, onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { NodeViewWrapper } from '@tiptap/vue-3';
import * as Y from 'yjs';
import FileStatus from '../FileStatus.vue';
import AnnotationLayer from './AnnotationLayer.vue';
import AnnotationToolbar from './AnnotationToolbar.vue';
import { DEFAULT_TOOL_STATE } from './types';
import type { AnnotationToolState } from './types';
import { useAnnotationSync } from './useAnnotationSync';
import { pendingUploadId } from '@/services/upload-offline';
import { useUploadsStore } from '@/stores/uploads';
import { useDecryptedFile } from '@/composables/useDecryptedFile';

const props = defineProps<{
  node: { attrs: { src: string; alt?: string | null; title?: string | null } };
  updateAttributes: (attrs: Record<string, unknown>) => void;
  editor: { isEditable: boolean };
  extension: { options: { ydoc?: Y.Doc | null } };
}>();

// Annotations live in the page's Y.Doc, keyed by the image src. Without a
// shared doc (no collaboration), a private doc keeps them for this view only.
const ydoc = props.extension.options.ydoc ?? new Y.Doc();
const { annotations, addAnnotation, updateAnnotation, removeAnnotation, migrateLegacy } =
  useAnnotationSync({ ydoc, targetKey: props.node.attrs.src });

const annotating = ref(false);
const toolState = ref<AnnotationToolState>({ ...DEFAULT_TOOL_STATE });
const imageRef = ref<HTMLImageElement | null>(null);
const displayWidth = ref(0);
const displayHeight = ref(0);

const { t } = useI18n();

/** Queue id of an image added offline and not uploaded yet, else null. */
const pendingId = computed(() => pendingUploadId(props.node.attrs.src));
/** Local copy of a queued image; null while loading or when this browser has none. */
const previewSrc = ref<string | null>(null);

watch(
  pendingId,
  (id) => {
    previewSrc.value = null;
    if (!id) return;
    useUploadsStore()
      .previewUrl(id)
      .then((url) => {
        if (pendingId.value === id) previewSrc.value = url;
      })
      .catch((error: unknown) => {
        console.error('Failed to read the queued image:', error);
      });
  },
  { immediate: true }
);

/** The uploaded image: decrypted in an encrypted workspace, else the src itself. */
const uploaded = useDecryptedFile(computed(() => (pendingId.value ? null : props.node.attrs.src)));

const imageSrc = computed(() => (pendingId.value ? previewSrc.value : uploaded.url.value));
/** Why an uploaded image is not there; null for a queued image. */
const fileStatus = computed(() =>
  pendingId.value || uploaded.status.value === 'ready' ? null : uploaded.status.value
);
const imageAlt = computed(() => props.node.attrs.alt ?? '');
const showLayer = computed(() => annotating.value || annotations.value.length > 0);

function activateAnnotations() {
  annotating.value = true;
}

function deactivateAnnotations() {
  annotating.value = false;
  toolState.value = { ...DEFAULT_TOOL_STATE };
}

function measure() {
  const img = imageRef.value;
  if (!img) return;
  displayWidth.value = img.clientWidth;
  displayHeight.value = img.clientHeight;
}

function handleImageLoad() {
  measure();
  const img = imageRef.value;
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    migrateLegacy({ width: img.naturalWidth, height: img.naturalHeight });
  }
}

let resizeObserver: ResizeObserver | null = null;

// Not once at mount: a decrypted or queued image is drawn later, and again after an unlock
watch(
  imageRef,
  (img) => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (!img) return;
    if (img.complete) handleImageLoad();
    if (typeof ResizeObserver === 'undefined') return;
    resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(img);
  },
  { flush: 'post' }
);

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
});
</script>

<template>
  <NodeViewWrapper class="image-node-view" data-drag-handle>
    <!-- The content of an "img" role is hidden from a screen reader: not while it is a message -->
    <div
      class="image-node-view__image-wrapper"
      :role="imageSrc ? 'img' : undefined"
      :aria-label="imageSrc ? imageAlt : undefined"
    >
      <div v-if="!imageSrc" class="image-node-view__waiting" data-testid="image-waiting">
        <FileStatus v-if="fileStatus" :status="fileStatus" />
        <template v-else>{{ t('offline.uploads.waiting') }}</template>
      </div>
      <img
        v-else
        ref="imageRef"
        :src="imageSrc"
        :alt="imageAlt"
        class="image-node-view__image"
        draggable="false"
        @load="handleImageLoad"
      />

      <!-- Annotate button (visible on hover) -->
      <button
        v-if="!annotating && editor.isEditable && !pendingId && imageSrc"
        data-testid="annotate-btn"
        class="image-node-view__annotate-btn"
        aria-label="Annotate image"
        @click.stop="activateAnnotations"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M11.5 1.5L14.5 4.5L5 14H2V11L11.5 1.5Z"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>

      <!-- Close annotations button -->
      <button
        v-if="annotating"
        data-testid="close-annotations-btn"
        class="image-node-view__close-btn"
        aria-label="Close annotations"
        @click.stop="deactivateAnnotations"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M4 4L12 12M12 4L4 12"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
          />
        </svg>
      </button>

      <!-- Annotation toolbar -->
      <AnnotationToolbar
        v-if="annotating"
        :tool-state="toolState"
        class="image-node-view__toolbar"
        @update:tool-state="toolState = $event"
      />

      <!-- Annotation overlay -->
      <AnnotationLayer
        v-if="showLayer"
        :width="displayWidth"
        :height="displayHeight"
        :annotations="annotations"
        :tool-state="toolState"
        :interactive="annotating"
        @annotation:create="addAnnotation"
        @annotation:update="updateAnnotation"
        @annotation:delete="removeAnnotation"
      />
    </div>
  </NodeViewWrapper>
</template>

<style scoped>
.image-node-view {
  position: relative;
  display: inline-block;
  max-width: 100%;
  margin: var(--space-2) 0;
  line-height: 0;
}

.image-node-view__image-wrapper {
  position: relative;
  display: inline-block;
  border-radius: var(--radius-md, 6px);
  overflow: hidden;
}

.image-node-view__waiting {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 8rem;
  padding: var(--space-4);
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
  background: var(--color-surface-sunken);
  border: 1px dashed var(--color-border);
  border-radius: var(--radius-md);
}

.image-node-view__image {
  display: block;
  max-width: 100%;
  height: auto;
  border-radius: var(--radius-md, 6px);
}

/* Annotate button — positioned top-right, visible on hover */
.image-node-view__annotate-btn,
.image-node-view__close-btn {
  position: absolute;
  top: var(--space-2, 8px);
  right: var(--space-2, 8px);
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  color: var(--color-text-primary, #2c2f2c);
  cursor: pointer;
  background: var(--color-surface, #ffffff);
  border: 1px solid var(--color-border, #e2e8e2);
  border-radius: var(--radius-sm, 4px);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
  opacity: 0;
  transition:
    opacity var(--transition-fast, 150ms),
    background var(--transition-fast, 150ms);
}

.image-node-view:hover .image-node-view__annotate-btn,
.image-node-view:hover .image-node-view__close-btn,
.image-node-view__annotate-btn:focus-visible,
.image-node-view__close-btn:focus-visible {
  opacity: 1;
}

/* Always show close button when annotating */
.image-node-view__close-btn {
  opacity: 1;
  background: var(--color-error, #c45c5c);
  color: var(--color-text-inverse, #ffffff);
  border-color: var(--color-error, #c45c5c);
}

.image-node-view__annotate-btn:hover {
  background: var(--color-accent-subtle, rgba(107, 143, 113, 0.1));
  border-color: var(--color-accent, #6b8f71);
}

.image-node-view__close-btn:hover {
  background: #b04848;
}

/* Toolbar — positioned above the image */
.image-node-view__toolbar {
  position: absolute;
  bottom: calc(100% + var(--space-2, 8px));
  left: 50%;
  z-index: 30;
  transform: translateX(-50%);
}
</style>
