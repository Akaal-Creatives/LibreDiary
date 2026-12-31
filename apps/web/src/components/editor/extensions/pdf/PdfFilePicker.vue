<script setup lang="ts">
import { onMounted, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import type { FileInfo } from '@librediary/shared';
import { filesService } from '@/services/files.service';
import { uploadWorkspaceFile } from '@/services/secure-files';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';

/** Upload a PDF or pick one already uploaded to the organisation. */
const props = defineProps<{ orgId: string; canCancel: boolean }>();

const emit = defineEmits<{ pick: [file: { id: string; name: string }]; cancel: [] }>();

const { t } = useI18n();

const PDF_MIME = 'application/pdf';
const selectId = useId();

const existing = ref<FileInfo[]>([]);
const selectedId = ref('');
const uploading = ref(false);
const error = ref<string | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);

onMounted(async () => {
  try {
    const { files } = await filesService.listFiles(props.orgId);
    existing.value = files.filter((f) => f.mimeType === PDF_MIME);
  } catch (e) {
    console.error('[pdf-block] list files failed:', e);
    error.value = 'pdfBlock.listFailed';
  }
});

async function handleFile(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  error.value = null;
  if (file.type !== PDF_MIME) {
    error.value = 'pdfBlock.notPdfFile';
    return;
  }
  uploading.value = true;
  try {
    const { file: uploaded } = await uploadWorkspaceFile(props.orgId, file);
    emit('pick', { id: uploaded.id, name: uploaded.originalName });
  } catch (e) {
    console.error('[pdf-block] upload failed:', e);
    error.value =
      e instanceof WorkspaceLockedError ? 'secureFiles.uploadLocked' : 'pdfBlock.uploadFailed';
  } finally {
    uploading.value = false;
    if (inputRef.value) inputRef.value.value = '';
  }
}

function pickExisting() {
  const file = existing.value.find((f) => f.id === selectedId.value);
  if (file) emit('pick', { id: file.id, name: file.originalName });
}
</script>

<template>
  <div class="pdf-picker" contenteditable="false">
    <label class="btn-quiet btn-quiet--primary pdf-upload" :aria-busy="uploading">
      {{ uploading ? t('pdfBlock.uploading') : t('pdfBlock.upload') }}
      <input
        ref="inputRef"
        type="file"
        accept="application/pdf"
        class="pdf-upload__input"
        :disabled="uploading"
        data-testid="pdf-upload-input"
        @change="handleFile"
      />
    </label>
    <div v-if="existing.length > 0" class="pdf-existing">
      <label class="pdf-existing__label" :for="selectId">{{ t('pdfBlock.orPick') }}</label>
      <select :id="selectId" v-model="selectedId" class="pdf-existing__select">
        <option value="" disabled>{{ t('pdfBlock.chooseFile') }}</option>
        <option v-for="file in existing" :key="file.id" :value="file.id">
          {{ file.originalName }}
        </option>
      </select>
      <button type="button" class="btn-quiet" :disabled="!selectedId" @click="pickExisting">
        {{ t('pdfBlock.useFile') }}
      </button>
    </div>
    <button v-if="canCancel" type="button" class="btn-quiet" @click="emit('cancel')">
      {{ t('pdfBlock.cancel') }}
    </button>
    <p v-if="error" class="pdf-picker__error" role="alert">{{ t(error) }}</p>
  </div>
</template>

<style scoped>
.pdf-picker {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  align-items: center;
  justify-content: center;
  padding: var(--space-6) var(--space-4);
}

.pdf-upload {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.pdf-upload:focus-within {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.pdf-upload__input {
  position: absolute;
  inset: 0;
  cursor: pointer;
  opacity: 0;
}

.pdf-existing {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}

.pdf-existing__label {
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

.pdf-existing__select {
  min-height: 28px;
  max-width: 16rem;
  padding: var(--space-1) var(--space-2);
  font-family: inherit;
  font-size: var(--text-xs);
  color: var(--color-text-primary);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.pdf-picker__error {
  flex-basis: 100%;
  margin: 0;
  padding: var(--space-1) var(--space-2);
  font-size: var(--text-xs);
  /* Error red on white is under 4.5:1, so the text stays primary on a red tint */
  color: var(--color-text-primary);
  background: var(--color-error-subtle);
  border-radius: var(--radius-sm);
  text-align: center;
}
</style>
