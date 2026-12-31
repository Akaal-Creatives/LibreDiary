<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PropertyType, FilesCellItem, RecurrenceStatus } from '@librediary/shared';
import {
  formatDuration,
  parseDuration,
  formatRecurrenceRule,
  parseRecurrenceRule,
} from '@librediary/shared/utils';
import type { DurationConfig } from '@librediary/shared/utils';
import { useOrganizationsStore } from '@/stores/organizations';
import { useDatabasesStore } from '@/stores/databases';
import { useFilesStore } from '@/stores/files';
import { resolveUploadUrl } from '@/utils/uploadUrl';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { useToast } from '@/composables/useToast';

const props = defineProps<{
  value: unknown;
  type: PropertyType;
  config?: Record<string, unknown> | null;
}>();

const { t } = useI18n();

const emit = defineEmits<{
  save: [value: unknown];
  cancel: [];
  startTimer: [];
  skipRecurrence: [];
  setRecurrenceStatus: [status: RecurrenceStatus];
}>();

const editValue = ref<string>('');
const inputRef = ref<HTMLInputElement | null>(null);
const showSelectDropdown = ref(false);
const showRecurrenceDropdown = ref(false);
const showPersonDropdown = ref(false);
const showRelationDropdown = ref(false);
const showFilesDropdown = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const localUploading = ref(false);
const localUploadProgress = ref(0);
const dropdownRef = ref<HTMLElement | null>(null);
const dropdownStyle = ref<Record<string, string>>({});

const organizationsStore = useOrganizationsStore();
const databasesStore = useDatabasesStore();
const filesStore = useFilesStore();

const currentFiles = computed<FilesCellItem[]>(() => {
  if (!Array.isArray(props.value)) return [];
  return props.value as FilesCellItem[];
});

const acceptAttribute = computed(() => {
  const allowed = props.config?.allowedMimeTypes as string[] | undefined;
  if (!allowed || allowed.length === 0) return undefined;
  return allowed.join(',');
});

const personMembers = computed(() => {
  return organizationsStore.members.map((m) => ({
    userId: m.user.id,
    name: m.user.name ?? m.user.email,
    email: m.user.email,
    avatarUrl: m.user.avatarUrl,
  }));
});

function getPersonInitials(name: string): string {
  return name
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase())
    .slice(0, 2)
    .join('');
}

function selectPerson(userId: string) {
  emit('save', userId);
}

function clearPerson() {
  emit('save', null);
}

const relationRows = computed(() => {
  const targetDbId = props.config?.targetDatabaseId as string | undefined;
  if (!targetDbId) return [];
  const targetDb = databasesStore.relatedDatabases.get(targetDbId);
  if (!targetDb) return [];
  const firstPropId = targetDb.properties?.sort((a, b) => a.position - b.position)[0]?.id;
  if (!firstPropId) return [];
  return targetDb.rows.map((row) => {
    const cells = row.cells as Record<string, unknown>;
    return { id: row.id, title: String(cells[firstPropId] ?? row.id) };
  });
});

function isRelationSelected(rowId: string): boolean {
  return Array.isArray(props.value) && (props.value as string[]).includes(rowId);
}

function toggleRelation(rowId: string) {
  const current = Array.isArray(props.value) ? [...(props.value as string[])] : [];
  const idx = current.indexOf(rowId);
  if (idx >= 0) {
    current.splice(idx, 1);
  } else {
    current.push(rowId);
  }
  emit('save', current);
}

function triggerUpload() {
  fileInputRef.value?.click();
}

async function handleFileUpload(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  localUploading.value = true;
  localUploadProgress.value = 0;
  try {
    const fileInfo = await filesStore.uploadFile(file);
    const newItem: FilesCellItem = {
      id: fileInfo.id,
      name: fileInfo.originalName,
      url: fileInfo.url ?? fileInfo.storagePath,
      mimeType: fileInfo.mimeType,
      // The server counts the encrypted bytes
      size: file.size,
    };
    emit('save', [...currentFiles.value, newItem]);
  } catch (err) {
    console.error('File upload failed:', err instanceof Error ? err.message : String(err));
    if (err instanceof WorkspaceLockedError) useToast().error(t('secureFiles.uploadLocked'));
  } finally {
    localUploading.value = false;
    localUploadProgress.value = 0;
    input.value = '';
  }
}

function removeFile(fileId: string) {
  const updated = currentFiles.value.filter((f) => f.id !== fileId);
  emit('save', updated);
}

async function positionDropdown() {
  await nextTick();
  const el = dropdownRef.value;
  if (!el) return;
  const parent = el.closest('.cell-editor')?.parentElement;
  if (!parent) return;

  const cellRect = parent.getBoundingClientRect();
  const dropdownHeight = el.offsetHeight;
  const spaceBelow = window.innerHeight - cellRect.bottom;
  const openAbove = spaceBelow < dropdownHeight && cellRect.top > spaceBelow;

  dropdownStyle.value = {
    position: 'fixed',
    left: `${cellRect.left}px`,
    minWidth: `${Math.max(cellRect.width, 180)}px`,
    ...(openAbove
      ? { bottom: `${window.innerHeight - cellRect.top}px`, top: 'auto' }
      : { top: `${cellRect.bottom}px`, bottom: 'auto' }),
  };
}

onMounted(async () => {
  if (props.type === 'CHECKBOX') {
    emit('save', props.value !== true);
    return;
  }

  if (props.type === 'RECURRENCE') {
    showRecurrenceDropdown.value = true;
    positionDropdown();
    return;
  }

  if (props.type === 'PERSON') {
    showPersonDropdown.value = true;
    positionDropdown();
    return;
  }

  if (props.type === 'RELATION') {
    showRelationDropdown.value = true;
    const targetDbId = props.config?.targetDatabaseId as string | undefined;
    if (targetDbId) {
      databasesStore.fetchRelatedDatabase(targetDbId);
    }
    positionDropdown();
    return;
  }

  if (props.type === 'FILES') {
    showFilesDropdown.value = true;
    positionDropdown();
    return;
  }

  if (props.type === 'SELECT' || props.type === 'MULTI_SELECT') {
    showSelectDropdown.value = true;
    editValue.value = String(props.value ?? '');
    positionDropdown();
  } else if (props.type === 'DURATION') {
    if (props.value != null) {
      const ms = Number(props.value);
      const durationConfig: DurationConfig = {
        precision: (props.config?.precision as DurationConfig['precision']) ?? 'seconds',
        format: (props.config?.format as DurationConfig['format']) ?? 'hms',
      };
      editValue.value = isNaN(ms) ? '' : formatDuration(ms, durationConfig);
    } else {
      editValue.value = '';
    }
  } else {
    editValue.value = props.value != null ? String(props.value) : '';
  }

  await nextTick();
  inputRef.value?.focus();
  inputRef.value?.select();
});

function save() {
  let finalValue: unknown = editValue.value;

  if (props.type === 'NUMBER') {
    const num = Number(editValue.value);
    finalValue = editValue.value === '' ? null : isNaN(num) ? null : num;
  } else if (props.type === 'DURATION') {
    finalValue = editValue.value === '' ? null : parseDuration(editValue.value);
  }

  emit('save', finalValue);
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter') {
    event.preventDefault();
    save();
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('cancel');
  }
  if (event.key === 'Tab') {
    save();
  }
}

function getSelectOptions(): string[] {
  const options = (props.config?.options as Array<{ label: string }>) ?? [];
  return options.map((o) => o.label);
}

function selectOption(option: string) {
  if (props.type === 'MULTI_SELECT') {
    const current = Array.isArray(props.value) ? [...(props.value as string[])] : [];
    const idx = current.indexOf(option);
    if (idx >= 0) {
      current.splice(idx, 1);
    } else {
      current.push(option);
    }
    emit('save', current);
  } else {
    emit('save', option);
  }
}

function isSelected(option: string): boolean {
  if (props.type === 'MULTI_SELECT') {
    return Array.isArray(props.value) && (props.value as string[]).includes(option);
  }
  return String(props.value ?? '') === option;
}

interface RecurrenceValue {
  rule: string | null;
  status: RecurrenceStatus | null;
  nextAt: string | null;
}

const recurrenceOptions: Array<{ label: string; rule: string }> = [
  { label: 'Daily', rule: 'FREQ=DAILY' },
  { label: 'Weekly', rule: 'FREQ=WEEKLY' },
  { label: 'Weekdays (Mon to Fri)', rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' },
  { label: 'Every 2 weeks', rule: 'FREQ=WEEKLY;INTERVAL=2' },
  { label: 'Monthly', rule: 'FREQ=MONTHLY' },
  { label: 'Quarterly', rule: 'FREQ=MONTHLY;INTERVAL=3' },
  { label: 'Yearly', rule: 'FREQ=YEARLY' },
];

const currentRecurrence = computed<RecurrenceValue>(() => {
  const v = props.value as RecurrenceValue | null;
  return { rule: v?.rule ?? null, status: v?.status ?? null, nextAt: v?.nextAt ?? null };
});

// A rule that is not one of the presets starts in the custom field
const customRule = ref(
  currentRecurrence.value.rule &&
    !recurrenceOptions.some((o) => o.rule === currentRecurrence.value.rule)
    ? currentRecurrence.value.rule
    : ''
);
const customRuleError = ref<string | null>(null);

function applyCustomRule() {
  let rule: string;
  try {
    rule = formatRecurrenceRule(parseRecurrenceRule(customRule.value));
  } catch {
    customRuleError.value =
      'Use FREQ=DAILY, WEEKLY, MONTHLY or YEARLY. Add INTERVAL=2, BYDAY=MO,WE,FR or BYMONTHDAY=1,15.';
    return;
  }
  customRuleError.value = null;
  emit('save', rule);
  emit('cancel');
}

function getInputType(): string {
  switch (props.type) {
    case 'NUMBER':
      return 'number';
    case 'DATE':
      return 'date';
    case 'EMAIL':
      return 'email';
    case 'URL':
      return 'url';
    case 'PHONE':
      return 'tel';
    default:
      return 'text';
  }
}
</script>

<template>
  <div class="cell-editor">
    <!-- Person dropdown -->
    <div
      v-if="type === 'PERSON' && showPersonDropdown"
      ref="dropdownRef"
      class="person-dropdown"
      :style="dropdownStyle"
    >
      <button v-if="value" class="person-clear" @mousedown.prevent="clearPerson">
        Clear selection
      </button>
      <button
        v-for="member in personMembers"
        :key="member.userId"
        class="person-option"
        :class="{ selected: String(value) === member.userId }"
        @mousedown.prevent="selectPerson(member.userId)"
      >
        <img
          v-if="member.avatarUrl"
          class="person-option-avatar"
          :src="resolveUploadUrl(member.avatarUrl)"
          :alt="member.name"
        />
        <span v-else class="person-option-initials">{{ getPersonInitials(member.name) }}</span>
        <span class="person-option-name">{{ member.name }}</span>
      </button>
      <div v-if="personMembers.length === 0" class="select-empty">No members found</div>
    </div>

    <!-- Relation dropdown -->
    <div
      v-if="type === 'RELATION' && showRelationDropdown"
      ref="dropdownRef"
      class="relation-dropdown"
      :style="dropdownStyle"
    >
      <button
        v-for="row in relationRows"
        :key="row.id"
        class="relation-option"
        :class="{ selected: isRelationSelected(row.id) }"
        @mousedown.prevent="toggleRelation(row.id)"
      >
        <span class="option-check">
          <svg
            v-if="isRelationSelected(row.id)"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
          >
            <path
              d="M2.5 6L5 8.5L9.5 3.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        {{ row.title }}
      </button>
      <div v-if="relationRows.length === 0" class="select-empty">No rows found</div>
      <button class="relation-done" @mousedown.prevent="emit('save', value)">Done</button>
    </div>

    <!-- Files dropdown -->
    <div
      v-if="type === 'FILES' && showFilesDropdown"
      ref="dropdownRef"
      class="files-dropdown"
      :style="dropdownStyle"
    >
      <div v-if="currentFiles.length > 0" class="files-list">
        <div v-for="file in currentFiles" :key="file.id" class="file-item">
          <span class="file-item-name">{{ file.name }}</span>
          <button class="file-remove-btn" @mousedown.prevent="removeFile(file.id)">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M3 3L9 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
              <path d="M9 3L3 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </svg>
          </button>
        </div>
      </div>
      <div v-if="localUploading" class="files-progress">Uploading…</div>
      <input
        ref="fileInputRef"
        type="file"
        style="display: none"
        :accept="acceptAttribute"
        @change="handleFileUpload"
      />
      <button
        class="files-upload-btn"
        :disabled="localUploading"
        @mousedown.prevent="triggerUpload"
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path d="M6 2V10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          <path d="M2 6H10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
        </svg>
        Upload file
      </button>
      <button class="files-done-btn" @mousedown.prevent="emit('save', currentFiles)">Done</button>
    </div>

    <!-- Recurrence dropdown -->
    <div
      v-if="type === 'RECURRENCE' && showRecurrenceDropdown"
      ref="dropdownRef"
      class="recurrence-dropdown"
      :style="dropdownStyle"
    >
      <div class="recurrence-section-label">Repeat</div>
      <button
        v-for="opt in recurrenceOptions"
        :key="opt.rule"
        class="recurrence-option"
        :class="{ selected: currentRecurrence.rule === opt.rule }"
        @mousedown.prevent="
          emit('save', opt.rule);
          emit('cancel');
        "
      >
        <span class="option-check">
          <svg
            v-if="currentRecurrence.rule === opt.rule"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
          >
            <path
              d="M2.5 6L5 8.5L9.5 3.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        {{ opt.label }}
      </button>

      <div class="recurrence-divider" />
      <form class="recurrence-custom" @submit.prevent="applyCustomRule">
        <label class="recurrence-section-label" for="recurrence-custom-rule">Custom rule</label>
        <div class="recurrence-custom-row">
          <input
            id="recurrence-custom-rule"
            v-model="customRule"
            class="cell-input recurrence-custom-input"
            placeholder="FREQ=WEEKLY;BYDAY=MO,WE,FR"
            spellcheck="false"
            autocomplete="off"
            :aria-invalid="customRuleError ? 'true' : 'false'"
            aria-describedby="recurrence-custom-error"
            @keydown.stop
            @keydown.esc="emit('cancel')"
          />
          <button type="submit" class="recurrence-action-btn">Apply</button>
        </div>
        <p
          v-if="customRuleError"
          id="recurrence-custom-error"
          class="recurrence-custom-error"
          role="alert"
        >
          {{ customRuleError }}
        </p>
      </form>

      <template v-if="currentRecurrence.rule && currentRecurrence.status !== 'CANCELLED'">
        <div class="recurrence-divider" />
        <div class="recurrence-actions">
          <button
            class="recurrence-action-btn"
            @mousedown.prevent="
              emit('skipRecurrence');
              emit('cancel');
            "
          >
            Skip next
          </button>
          <button
            v-if="currentRecurrence.status !== 'PAUSED'"
            class="recurrence-action-btn"
            @mousedown.prevent="
              emit('setRecurrenceStatus', 'PAUSED');
              emit('cancel');
            "
          >
            Pause
          </button>
          <button
            v-else
            class="recurrence-action-btn"
            @mousedown.prevent="
              emit('setRecurrenceStatus', 'ACTIVE');
              emit('cancel');
            "
          >
            Resume
          </button>
          <button
            class="recurrence-action-btn recurrence-action-btn--danger"
            @mousedown.prevent="
              emit('setRecurrenceStatus', 'CANCELLED');
              emit('cancel');
            "
          >
            Cancel
          </button>
        </div>
      </template>
    </div>

    <!-- Select / Multi-select dropdown -->
    <div
      v-if="(type === 'SELECT' || type === 'MULTI_SELECT') && showSelectDropdown"
      ref="dropdownRef"
      class="select-dropdown"
      :style="dropdownStyle"
    >
      <button
        v-for="option in getSelectOptions()"
        :key="option"
        class="select-option"
        :class="{ selected: isSelected(option) }"
        @mousedown.prevent="selectOption(option)"
      >
        <span v-if="type === 'MULTI_SELECT'" class="option-check">
          <svg v-if="isSelected(option)" width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path
              d="M2.5 6L5 8.5L9.5 3.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        {{ option }}
      </button>
      <div v-if="getSelectOptions().length === 0" class="select-empty">No options configured</div>
      <button
        v-if="type === 'MULTI_SELECT'"
        class="select-done"
        @mousedown.prevent="emit('save', value)"
      >
        Done
      </button>
    </div>

    <!-- Duration input with timer quick-start -->
    <div v-else-if="type === 'DURATION'" class="duration-editor">
      <input
        ref="inputRef"
        v-model="editValue"
        class="cell-input duration-input"
        type="text"
        placeholder="e.g. 1h 30m 45s"
        @blur="save"
        @keydown="handleKeydown"
      />
      <button
        class="duration-timer-btn"
        aria-label="Start timer"
        title="Start timer"
        @mousedown.prevent="emit('startTimer')"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2" />
          <path
            d="M7 4V7L9 9"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </div>

    <!-- Standard text/number/date input -->
    <input
      v-else
      ref="inputRef"
      v-model="editValue"
      class="cell-input"
      :type="getInputType()"
      @blur="save"
      @keydown="handleKeydown"
    />
  </div>
</template>

<style scoped>
.cell-editor {
  position: relative;
  width: 100%;
}

.cell-input {
  width: 100%;
  padding: var(--space-1) var(--space-2);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-surface);
  border: 2px solid var(--color-accent);
  border-radius: var(--radius-sm);
  outline: none;
}

.cell-input:focus {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 20%, transparent);
}

/* Select Dropdown */
.select-dropdown {
  position: fixed;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  min-width: 180px;
  max-height: 240px;
  overflow-y: auto;
  padding: var(--space-1);
  background: var(--color-surface-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.select-option {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  transition: all var(--transition-fast);
}

.select-option:hover {
  background: var(--color-hover);
  color: var(--color-text-primary);
}

.select-option.selected {
  color: var(--color-accent);
  font-weight: 500;
}

.option-check {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.select-empty {
  padding: var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
  text-align: center;
}

.select-done {
  padding: var(--space-2);
  margin-top: var(--space-1);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-accent);
  cursor: pointer;
  background: transparent;
  border: none;
  border-top: 1px solid var(--color-border-subtle);
  transition: all var(--transition-fast);
}

.select-done:hover {
  background: var(--color-hover);
}

/* Person Dropdown */
.person-dropdown {
  position: fixed;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  min-width: 200px;
  max-height: 240px;
  overflow-y: auto;
  padding: var(--space-1);
  background: var(--color-surface-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.person-option {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  transition: all var(--transition-fast);
}

.person-option:hover {
  background: var(--color-hover);
  color: var(--color-text-primary);
}

.person-option.selected {
  color: var(--color-accent);
  font-weight: 500;
}

.person-option-avatar {
  width: 20px;
  height: 20px;
  border-radius: var(--radius-full);
  object-fit: cover;
  flex-shrink: 0;
}

.person-option-initials {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  font-size: 9px;
  font-weight: 600;
  color: var(--color-on-accent);
  background: var(--color-accent-solid);
  border-radius: var(--radius-full);
  flex-shrink: 0;
}

.person-option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.person-clear {
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-xs);
  color: var(--color-error);
  cursor: pointer;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--color-border-subtle);
  transition: background var(--transition-fast);
}

.person-clear:hover {
  background: var(--color-hover);
}

/* Relation Dropdown */
.relation-dropdown {
  position: fixed;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  min-width: 200px;
  max-height: 240px;
  overflow-y: auto;
  padding: var(--space-1);
  background: var(--color-surface-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.relation-option {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  transition: all var(--transition-fast);
}

.relation-option:hover {
  background: var(--color-hover);
  color: var(--color-text-primary);
}

.relation-option.selected {
  color: var(--color-accent);
  font-weight: 500;
}

.relation-done {
  padding: var(--space-2);
  margin-top: var(--space-1);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-accent);
  cursor: pointer;
  background: transparent;
  border: none;
  border-top: 1px solid var(--color-border-subtle);
  transition: all var(--transition-fast);
}

.relation-done:hover {
  background: var(--color-hover);
}

/* Files Dropdown */
.files-dropdown {
  position: fixed;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  min-width: 220px;
  max-height: 280px;
  overflow-y: auto;
  padding: var(--space-1);
  background: var(--color-surface-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.files-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-1);
}

.file-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-1-5) var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.file-item-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.file-remove-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  color: var(--color-text-tertiary);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
  transition: all var(--transition-fast);
}

.file-remove-btn:hover {
  color: var(--color-error);
  background: var(--color-hover);
}

.files-upload-btn {
  display: flex;
  gap: var(--space-1);
  align-items: center;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-accent);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  transition: background var(--transition-fast);
}

.files-upload-btn:hover {
  background: var(--color-hover);
}

.files-upload-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.files-done-btn {
  padding: var(--space-2);
  margin-top: var(--space-1);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-accent);
  cursor: pointer;
  background: transparent;
  border: none;
  border-top: 1px solid var(--color-border-subtle);
  transition: all var(--transition-fast);
}

.files-done-btn:hover {
  background: var(--color-hover);
}

.files-progress {
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

/* Duration Editor */
.duration-editor {
  display: flex;
  gap: var(--space-1);
  align-items: center;
  width: 100%;
}

.duration-input {
  flex: 1;
}

.duration-timer-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  color: var(--color-text-tertiary);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
  transition: all var(--transition-fast);
}

.duration-timer-btn:hover {
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 10%, transparent);
}

/* Recurrence Dropdown */
.recurrence-dropdown {
  position: fixed;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  min-width: 200px;
  padding: var(--space-1);
  background: var(--color-surface-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.recurrence-section-label {
  padding: var(--space-1-5) var(--space-3);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.recurrence-option {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  transition: all var(--transition-fast);
}

.recurrence-option:hover {
  background: var(--color-hover);
  color: var(--color-text-primary);
}

.recurrence-option.selected {
  color: var(--color-accent);
  font-weight: 500;
}

.recurrence-divider {
  height: 1px;
  margin: var(--space-1) var(--space-2);
  background: var(--color-border-subtle);
}

.recurrence-actions {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-bottom: var(--space-1);
}

.recurrence-action-btn {
  padding: var(--space-1-5) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  transition: all var(--transition-fast);
}

.recurrence-action-btn:hover {
  background: var(--color-hover);
  color: var(--color-text-primary);
}

.recurrence-action-btn--danger {
  color: var(--color-error);
}

.recurrence-custom {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-bottom: var(--space-1-5);
}

.recurrence-custom-row {
  display: flex;
  gap: var(--space-1);
  align-items: center;
  padding: 0 var(--space-2);
}

.recurrence-custom-input {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.recurrence-custom-error {
  margin: 0;
  padding: 0 var(--space-3);
  font-size: var(--text-xs);
  color: var(--color-error);
}

.recurrence-action-btn--danger:hover {
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
}
</style>
