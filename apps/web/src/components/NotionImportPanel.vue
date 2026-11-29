<script setup lang="ts">
/**
 * Import a Notion export zip as templates. Loaded on demand from the template
 * library, so people who never import never download it.
 */
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useTemplatesStore } from '@/stores/templates';
import { ApiError } from '@/services/api';
import type { NotionImportResult } from '@/services/templates.service';

const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const templatesStore = useTemplatesStore();

type Phase = 'idle' | 'uploading' | 'importing' | 'done' | 'error';

const MAX_BYTES = 25 * 1024 * 1024;

const phase = ref<Phase>('idle');
const file = ref<File | null>(null);
const progress = ref(0);
const result = ref<NotionImportResult | null>(null);
const errorKey = ref<string | null>(null);
/** One key per chosen file: a retry of the same file reuses it. */
let idempotencyKey = '';

const ERROR_KEYS: Record<string, string> = {
  NOT_A_ZIP: 'notionImport.errorNotZip',
  ZIP_UNSAFE_PATH: 'notionImport.errorUnsafe',
  ZIP_TOO_LARGE: 'notionImport.errorTooLarge',
  ZIP_TOO_MANY_FILES: 'notionImport.errorTooMany',
  TOO_MANY_PAGES: 'notionImport.errorTooMany',
  TOO_MANY_IMAGES: 'notionImport.errorTooMany',
  NO_PAGES: 'notionImport.errorNoPages',
  ENCRYPTED_ORG: 'notionImport.errorEncrypted',
  IMPORT_IN_PROGRESS: 'notionImport.errorInProgress',
  FILE_TOO_LARGE: 'notionImport.errorImage',
  FILE_TYPE_NOT_ALLOWED: 'notionImport.errorImage',
  NETWORK_ERROR: 'notionImport.errorNetwork',
};

const busy = computed(() => phase.value === 'uploading' || phase.value === 'importing');

const skippedText = computed(() => {
  const skipped = result.value?.summary.skipped ?? {};
  const total = Object.values(skipped).reduce((n, c) => n + c, 0);
  return total > 0 ? t('notionImport.skipped', { count: total }) : '';
});

function onPick(event: Event) {
  const input = event.target as HTMLInputElement;
  const picked = input.files?.[0] ?? null;
  input.value = '';
  if (!picked) return;
  file.value = picked;
  idempotencyKey = crypto.randomUUID();
  result.value = null;
  if (picked.size > MAX_BYTES) {
    errorKey.value = 'notionImport.errorTooLarge';
    phase.value = 'error';
    return;
  }
  void runImport();
}

async function runImport() {
  if (!file.value) return;
  errorKey.value = null;
  progress.value = 0;
  phase.value = 'uploading';
  try {
    result.value = await templatesStore.importFromNotion(
      file.value,
      idempotencyKey,
      (loaded, total) => {
        progress.value = Math.round((loaded / total) * 100);
        if (loaded >= total) phase.value = 'importing';
      }
    );
    phase.value = 'done';
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'UNKNOWN';
    errorKey.value = ERROR_KEYS[code] ?? 'notionImport.errorGeneric';
    phase.value = 'error';
  }
}
</script>

<template>
  <section class="notion-import" :aria-label="t('notionImport.title')" :aria-busy="busy">
    <div class="notion-import-head">
      <h3 class="notion-import-title">{{ t('notionImport.title') }}</h3>
      <button type="button" class="btn-quiet" :disabled="busy" @click="emit('close')">
        {{ t('common.close') }}
      </button>
    </div>
    <p class="notion-import-hint">{{ t('notionImport.hint') }}</p>

    <div class="notion-import-actions">
      <label class="btn-quiet btn-quiet--primary notion-import-pick" :class="{ disabled: busy }">
        <input
          type="file"
          accept=".zip,application/zip"
          class="visually-hidden"
          :disabled="busy"
          data-testid="notion-import-input"
          @change="onPick"
        />
        {{ t('notionImport.choose') }}
      </label>
      <span v-if="file" class="notion-import-file">{{ file.name }}</span>
    </div>

    <div role="status" aria-live="polite" class="notion-import-status">
      <template v-if="phase === 'uploading'">
        <progress class="notion-import-progress" max="100" :value="progress" />
        <span>{{ t('notionImport.uploading', { percent: progress }) }}</span>
      </template>
      <span v-else-if="phase === 'importing'">{{ t('notionImport.importing') }}</span>
      <template v-else-if="phase === 'done' && result">
        <p class="notion-import-done">
          {{ t('notionImport.done', { count: result.templates.length }) }}
          {{
            t('notionImport.contents', {
              images: result.summary.images,
              tables: result.summary.tables,
            })
          }}
        </p>
        <p v-if="skippedText" class="notion-import-skipped">{{ skippedText }}</p>
      </template>
    </div>

    <div v-if="phase === 'error' && errorKey" role="alert" class="notion-import-error">
      <span>{{ t(errorKey) }}</span>
      <button
        v-if="file && errorKey !== 'notionImport.errorTooLarge'"
        type="button"
        class="btn-quiet"
        @click="runImport"
      >
        {{ t('common.tryAgain') }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.notion-import {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: var(--space-3) var(--space-5) 0;
  padding: var(--space-3) var(--space-4);
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-lg);
}

.notion-import-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.notion-import-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-text-primary);
}

.notion-import-hint,
.notion-import-skipped {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

.notion-import-actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
}

.notion-import-pick {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.notion-import-pick:focus-within {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.notion-import-pick.disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.notion-import-file {
  overflow: hidden;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.notion-import-status {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-sm);
  color: var(--color-text-primary);
}

.notion-import-status:empty {
  display: none;
}

.notion-import-progress {
  width: 100%;
  height: 6px;
  accent-color: var(--color-accent);
}

.notion-import-done {
  margin: 0;
}

.notion-import-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-error-subtle);
  border-left: 3px solid var(--color-error);
  border-radius: var(--radius-sm);
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
</style>
