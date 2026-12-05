<script setup lang="ts">
import { ref, nextTick, onBeforeUnmount } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PropertyType } from '@librediary/shared';
import type { DbConflictRecord } from '@/services/database-offline';
import { useDatabasesStore } from '@/stores';
import { useToast } from '@/composables/useToast';
import { CellRenderer } from './cells';

/**
 * Marker on a cell whose offline edit overwrote another change (rule D2).
 * It opens a panel with the overwritten value: restore it, or keep the
 * current value.
 */
const props = defineProps<{
  conflict: DbConflictRecord;
  type: PropertyType;
  config: Record<string, unknown> | null;
}>();

const databasesStore = useDatabasesStore();
const toast = useToast();
const { t } = useI18n();
const open = ref(false);
const busy = ref(false);
/** Fixed position of the panel: it renders in <body>, so a scrolling table cannot clip it. */
const position = ref({ top: 0, left: 0 });

const PANEL_WIDTH = 260;
const EDGE = 8;

function place() {
  const rect = trigger.value?.getBoundingClientRect();
  if (!rect) return;
  position.value = {
    top: rect.bottom + 4,
    left: Math.max(EDGE, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - EDGE)),
  };
}
const panel = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const panelId = `conflict-${props.conflict.key.replace(/[^A-Za-z0-9_-]/g, '-')}`;

function onDocumentClick(event: MouseEvent) {
  const target = event.target as Node;
  if (!panel.value?.contains(target) && !trigger.value?.contains(target)) close();
}

async function show() {
  place();
  open.value = true;
  document.addEventListener('mousedown', onDocumentClick);
  // The panel does not follow the cell: close it when the page moves
  window.addEventListener('scroll', close, true);
  window.addEventListener('resize', close);
  await nextTick();
  panel.value?.querySelector<HTMLButtonElement>('button')?.focus();
}

function close() {
  if (!open.value) return;
  open.value = false;
  removeListeners();
  trigger.value?.focus();
}

function removeListeners() {
  document.removeEventListener('mousedown', onDocumentClick);
  window.removeEventListener('scroll', close, true);
  window.removeEventListener('resize', close);
}

onBeforeUnmount(removeListeners);

async function run(action: () => Promise<void>, failedKey: string) {
  busy.value = true;
  try {
    await action();
    close();
  } catch (error) {
    console.error(error);
    toast.error(t(failedKey));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <span class="conflict" @click.stop>
    <button
      ref="trigger"
      type="button"
      class="conflict-marker"
      :aria-label="$t('databases.conflict.open')"
      :aria-expanded="open"
      :aria-controls="panelId"
      @click="open ? close() : show()"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path
          d="M6 1.5L11 10.5H1L6 1.5Z"
          stroke="currentColor"
          stroke-width="1.3"
          stroke-linejoin="round"
        />
        <path d="M6 5V7.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        <circle cx="6" cy="8.7" r="0.6" fill="currentColor" />
      </svg>
    </button>
    <Teleport to="body">
      <div
        v-if="open"
        :id="panelId"
        ref="panel"
        class="conflict-panel"
        role="dialog"
        :aria-label="$t('databases.conflict.title')"
        :style="{ top: `${position.top}px`, left: `${position.left}px` }"
        @keydown.esc.stop="close"
      >
        <p class="conflict-text">{{ $t('databases.conflict.description') }}</p>
        <div class="conflict-value">
          <CellRenderer
            :value="props.conflict.overwritten"
            :type="props.type"
            :config="props.config"
            :row-cells="{}"
          />
        </div>
        <div class="conflict-actions">
          <button
            type="button"
            class="conflict-btn conflict-btn--primary"
            :disabled="busy"
            @click="
              run(() => databasesStore.restoreConflict(props.conflict), 'databases.conflict.failed')
            "
          >
            {{ $t('databases.conflict.restore') }}
          </button>
          <button
            type="button"
            class="conflict-btn"
            :disabled="busy"
            @click="
              run(
                () => databasesStore.dismissConflict(props.conflict.key),
                'databases.conflict.failed'
              )
            "
          >
            {{ $t('databases.conflict.keep') }}
          </button>
        </div>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.conflict {
  position: relative;
  display: inline-flex;
  margin-left: var(--space-1);
  vertical-align: middle;
}

.conflict-marker {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  min-height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-warning-subtle);
  color: var(--color-warning);
  cursor: pointer;
}

.conflict-marker:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}

.conflict-panel {
  position: fixed;
  z-index: var(--z-dropdown);
  width: 260px;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-dropdown);
}

.conflict-text {
  margin: 0 0 var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}

.conflict-value {
  padding: var(--space-2);
  margin-bottom: var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--color-hover);
  font-size: var(--text-sm);
}

.conflict-actions {
  display: flex;
  gap: var(--space-2);
}

.conflict-btn {
  padding: var(--space-1) var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-surface);
  color: var(--color-text-primary);
  font-size: var(--text-xs);
  cursor: pointer;
}

.conflict-btn--primary {
  border-color: var(--color-accent-solid);
  background: var(--color-accent-solid);
  color: var(--color-on-accent);
}

.conflict-btn:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}

.conflict-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
</style>
