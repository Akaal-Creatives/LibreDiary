<script setup lang="ts">
/** What one saved copy holds, with the two ways to bring it back. */
import { computed, defineAsyncComponent } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SavedCopySummary } from '@/services/pages.service';
import type { SavedCopyContent } from '@/services/saved-copy';
import { savedCopyName } from '@/utils/savedCopyName';
import { usePreviewContent } from '@/composables/usePreviewContent';
import { CANVAS_MAP } from '@/services/unite-maps';
import type { CanvasElementMap } from '@/components/canvas/canvasTypes';

// The editor's own node views, read-only: callouts, tables, maths and images look as in the page
const TiptapEditor = defineAsyncComponent(() => import('@/components/editor/TiptapEditor.vue'));
// A canvas copy is drawn by the canvas itself, read-only
const WhiteboardCanvas = defineAsyncComponent(
  () => import('@/components/canvas/WhiteboardCanvas.vue')
);

const props = defineProps<{
  copy: SavedCopySummary;
  /** Null while the copy is on its way. */
  content: SavedCopyContent | null;
  failed: boolean;
  /** `ready`: the live page can take the copy. */
  access: 'ready' | 'read-only' | 'not-live';
  restoring: boolean;
  /** A canvas: the copy is drawn, and its elements can be added back. */
  canvas?: boolean;
}>();

const emit = defineEmits<{ back: []; compare: []; replace: [] }>();

const { t } = useI18n();

const { text, absent } = usePreviewContent(
  props,
  { failed: 'savedCopies.failedToRead', locked: 'savedCopies.locked' },
  (content) =>
    content.kind === 'unreadable' && content.why === 'editors-only'
      ? 'savedCopies.editorsOnly'
      : 'savedCopies.unreadable'
);
/** The elements of a canvas copy, or null when the copy is not a Yjs state. */
const elements = computed((): CanvasElementMap | null => {
  const doc = props.canvas ? text.value?.doc : null;
  // Own properties are defined, never assigned: a key such as __proto__ is only a key
  return doc ? (Object.fromEntries(doc.getMap(CANVAS_MAP).entries()) as CanvasElementMap) : null;
});
const elementCount = computed(() => Object.keys(elements.value ?? {}).length);

const restorable = computed(() => (props.canvas ? elementCount.value > 0 : !!text.value?.blocks));

const advice = computed(() => {
  if (!text.value) return null;
  if (props.access === 'read-only') return 'savedCopies.readOnly';
  if (props.canvas) {
    if (!restorable.value) return 'savedCopies.canvasCannotRestore';
    return props.access === 'not-live'
      ? 'savedCopies.canvasNotLive'
      : 'savedCopies.canvasRestoreNote';
  }
  if (props.access === 'not-live') return 'savedCopies.notLive';
  return restorable.value ? 'savedCopies.restoreNote' : 'savedCopies.cannotRestore';
});

const offersRestore = computed(() => props.access === 'ready' && restorable.value);

/** Which body the preview shows, with what it needs: one name per branch keeps the template flat. */
type PreviewBody =
  | { kind: 'absent'; note: string }
  | { kind: 'canvas'; elements: CanvasElementMap }
  | { kind: 'page'; html: string }
  | { kind: 'text'; text: string }
  | { kind: 'empty' };

const body = computed((): PreviewBody | null => {
  if (absent.value) return { kind: 'absent', note: absent.value };
  if (!text.value) return null;
  if (elements.value) return { kind: 'canvas', elements: elements.value };
  const { html, text: plain } = text.value;
  if (html && plain) return { kind: 'page', html };
  return plain ? { kind: 'text', text: plain } : { kind: 'empty' };
});

/** Which restore buttons show: a canvas adds back, a page compares or replaces. */
const actions = computed(() => {
  if (!offersRestore.value) return null;
  return props.canvas ? 'add-back' : 'compare-replace';
});

/** A click while a restore runs does nothing: the button stays focusable, not disabled. */
function act(name: 'compare' | 'replace'): void {
  if (props.restoring) return;
  if (name === 'compare') emit('compare');
  else emit('replace');
}
</script>

<template>
  <div class="version-preview">
    <h3 ref="heading" class="preview-title" tabindex="-1">{{ savedCopyName(copy, t) }}</h3>
    <p v-if="body?.kind === 'absent'" class="preview-note">{{ t(body.note) }}</p>
    <template v-else-if="body?.kind === 'canvas'">
      <div
        v-if="elementCount > 0"
        class="preview-canvas"
        role="region"
        data-test="preview-canvas"
        :aria-label="t('savedCopies.canvasPreviewLabel')"
      >
        <WhiteboardCanvas :elements="body.elements" active-tool="none" read-only />
      </div>
      <p class="preview-note" data-test="canvas-count">
        {{ t('savedCopies.canvasCount', elementCount) }}
      </p>
    </template>
    <div
      v-else-if="body?.kind === 'page'"
      class="preview-page"
      role="region"
      tabindex="0"
      data-test="preview-page"
      :aria-label="t('savedCopies.previewLabel')"
    >
      <TiptapEditor :model-value="body.html" :editable="false" raw-read-only />
    </div>
    <pre
      v-else-if="body?.kind === 'text'"
      class="preview-text"
      tabindex="0"
      :aria-label="t('savedCopies.previewLabel')"
      >{{ body.text }}</pre>
    <p v-else-if="body?.kind === 'empty'" class="preview-note">
      {{ t('savedCopies.previewEmpty') }}
    </p>
    <p v-if="advice" class="preview-note" data-test="advice">{{ t(advice) }}</p>
    <div class="preview-actions">
      <button type="button" data-test="back" @click="emit('back')">{{ t('common.back') }}</button>
      <button
        v-if="actions === 'add-back'"
        type="button"
        data-test="add-back"
        :aria-disabled="restoring"
        @click="act('replace')"
      >
        {{ t('savedCopies.addBack') }}
      </button>
      <template v-else-if="actions === 'compare-replace'">
        <button
          type="button"
          data-test="compare"
          :aria-disabled="restoring"
          @click="act('compare')"
        >
          {{ t('savedCopies.compare') }}
        </button>
        <button
          type="button"
          data-test="replace"
          :aria-disabled="restoring"
          @click="act('replace')"
        >
          {{ t('savedCopies.replace') }}
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped src="./version-preview.css"></style>

<style scoped>
.preview-page {
  max-height: 20rem;
  padding: var(--space-3);
  margin: 0 0 var(--space-3);
  overflow: auto;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.preview-canvas {
  position: relative;
  height: 20rem;
  margin: 0 0 var(--space-3);
  overflow: hidden;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.preview-page:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}
</style>
