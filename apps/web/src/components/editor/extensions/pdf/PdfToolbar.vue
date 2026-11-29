<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { MAX_ZOOM, MIN_ZOOM, parsePageInput } from './pdfLayout';

const props = defineProps<{
  fileName: string;
  ready: boolean;
  page: number;
  pageCount: number;
  zoom: number;
  annotating: boolean;
  editable: boolean;
  hasFile: boolean;
  placingNote: boolean;
  /** Page comments need the page; without it the button is hidden. */
  canComment: boolean;
}>();

const emit = defineEmits<{
  goToPage: [page: number];
  zoomIn: [];
  zoomOut: [];
  fitWidth: [];
  toggleAnnotate: [];
  togglePlaceNote: [];
  commentOnPage: [];
  exportPage: [];
  replace: [];
}>();

const { t } = useI18n();

// The input shows the current page; the user's typing is kept until Enter or blur
const pageInput = ref(String(props.page));
const pageInputInvalid = ref(false);
watch(
  () => props.page,
  (page) => {
    pageInput.value = String(page);
    pageInputInvalid.value = false;
  }
);

function commitPage() {
  const page = parsePageInput(pageInput.value, props.pageCount);
  if (page === null) {
    pageInputInvalid.value = true;
    return;
  }
  pageInputInvalid.value = false;
  emit('goToPage', page);
}
</script>

<template>
  <div class="block-toolbar" contenteditable="false">
    <div class="block-toolbar__title">
      <span class="block-toolbar__label">{{ t('pdfBlock.label') }}</span>
      <span v-if="fileName" class="block-toolbar__source">{{ fileName }}</span>
    </div>
    <div class="block-toolbar__actions">
      <template v-if="ready">
        <div class="block-toolbar__actions" role="group" :aria-label="t('pdfBlock.pageNavigation')">
          <button
            type="button"
            class="btn-quiet"
            :disabled="page <= 1"
            :aria-label="t('pdfBlock.previousPage')"
            @click="emit('goToPage', page - 1)"
          >
            &lsaquo;
          </button>
          <label class="pdf-page-field">
            <span class="sr-only">{{ t('pdfBlock.pageNumber') }}</span>
            <input
              v-model="pageInput"
              class="pdf-page-input"
              inputmode="numeric"
              :aria-invalid="pageInputInvalid"
              @keydown.enter.prevent="commitPage"
              @blur="commitPage"
            />
            <span class="pdf-page-count">{{ t('pdfBlock.ofPages', { count: pageCount }) }}</span>
          </label>
          <button
            type="button"
            class="btn-quiet"
            :disabled="page >= pageCount"
            :aria-label="t('pdfBlock.nextPage')"
            @click="emit('goToPage', page + 1)"
          >
            &rsaquo;
          </button>
        </div>
        <div class="block-toolbar__actions" role="group" :aria-label="t('pdfBlock.zoom')">
          <button
            type="button"
            class="btn-quiet"
            :disabled="zoom <= MIN_ZOOM"
            :aria-label="t('pdfBlock.zoomOut')"
            @click="emit('zoomOut')"
          >
            &minus;
          </button>
          <span class="pdf-zoom" aria-live="polite">{{ Math.round(zoom * 100) }}%</span>
          <button
            type="button"
            class="btn-quiet"
            :disabled="zoom >= MAX_ZOOM"
            :aria-label="t('pdfBlock.zoomIn')"
            @click="emit('zoomIn')"
          >
            +
          </button>
          <button type="button" class="btn-quiet" @click="emit('fitWidth')">
            {{ t('pdfBlock.fitWidth') }}
          </button>
        </div>
        <button
          v-if="editable"
          type="button"
          class="btn-quiet"
          :aria-pressed="annotating"
          data-testid="pdf-annotate"
          @click="emit('toggleAnnotate')"
        >
          {{ annotating ? t('pdfBlock.doneAnnotating') : t('pdfBlock.annotate') }}
        </button>
        <button
          v-if="editable"
          type="button"
          class="btn-quiet"
          :aria-pressed="placingNote"
          data-testid="pdf-add-note"
          @click="emit('togglePlaceNote')"
        >
          {{ t('pdfBlock.addMarginNote') }}
        </button>
        <button
          v-if="canComment"
          type="button"
          class="btn-quiet"
          data-testid="pdf-comment-page"
          @click="emit('commentOnPage')"
        >
          {{ t('pdfBlock.commentOnPage') }}
        </button>
        <button type="button" class="btn-quiet" @click="emit('exportPage')">
          {{ t('pdfBlock.exportPage') }}
        </button>
      </template>
      <button v-if="editable && hasFile" type="button" class="btn-quiet" @click="emit('replace')">
        {{ t('pdfBlock.replace') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.pdf-page-field {
  display: flex;
  gap: var(--space-1);
  align-items: center;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

.pdf-page-input {
  width: 3.5em;
  min-height: 28px;
  padding: var(--space-1);
  font-family: inherit;
  font-size: var(--text-xs);
  color: var(--color-text-primary);
  text-align: center;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.pdf-page-input:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.pdf-page-input[aria-invalid='true'] {
  border-color: var(--color-error);
}

.pdf-zoom {
  min-width: 3.5em;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  text-align: center;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
