<script setup lang="ts">
/**
 * Choose the tasks that must end before one task starts. A choice that would
 * close a dependency loop is refused here, and the loop is named.
 */
import { computed, nextTick, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { GanttNode } from '@librediary/shared';
import { cycleIfDepsChange } from '@librediary/shared';

const props = defineProps<{
  taskId: string;
  taskTitle: string;
  /** Every row of the database, as dependency nodes. */
  nodes: readonly GanttNode[];
  titles: ReadonlyMap<string, string>;
  selected: readonly string[];
}>();

const emit = defineEmits<{
  save: [ids: string[]];
  close: [];
}>();

const { t } = useI18n();
const query = ref('');
const chosen = ref<string[]>([...props.selected]);
const refusal = ref<string | null>(null);
const searchRef = ref<HTMLInputElement | null>(null);

const titleOf = (id: string): string => props.titles.get(id) || t('databases.gantt.untitled');

const candidates = computed(() => {
  const q = query.value.trim().toLowerCase();
  return props.nodes
    .filter((n) => n.id !== props.taskId)
    .map((n) => ({ id: n.id, title: titleOf(n.id) }))
    .filter((c) => q === '' || c.title.toLowerCase().includes(q));
});

function toggle(id: string) {
  refusal.value = null;
  const next = chosen.value.includes(id)
    ? chosen.value.filter((c) => c !== id)
    : [...chosen.value, id];
  const cycle = cycleIfDepsChange(props.nodes, props.taskId, next);
  if (cycle) {
    refusal.value = t('databases.gantt.cycleRefused', {
      loop: cycle.map(titleOf).join(' → '),
    });
    return;
  }
  chosen.value = next;
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation();
    emit('close');
  }
}

onMounted(async () => {
  await nextTick();
  searchRef.value?.focus();
});
</script>

<template>
  <div
    class="gantt-picker"
    role="dialog"
    :aria-label="
      t('databases.gantt.dependenciesOf', { task: taskTitle || t('databases.gantt.untitled') })
    "
    @keydown="onKeydown"
  >
    <p class="gantt-picker__title">
      {{
        t('databases.gantt.dependenciesOf', { task: taskTitle || t('databases.gantt.untitled') })
      }}
    </p>
    <p class="gantt-picker__hint">{{ t('databases.gantt.dependenciesHint') }}</p>
    <input
      ref="searchRef"
      v-model="query"
      class="gantt-picker__search"
      type="search"
      :placeholder="t('databases.gantt.searchTasks')"
      :aria-label="t('databases.gantt.searchTasks')"
    />
    <p v-if="refusal" class="gantt-picker__refusal" role="alert">{{ refusal }}</p>
    <ul class="gantt-picker__list">
      <li v-for="c in candidates" :key="c.id">
        <label class="gantt-picker__option">
          <input type="checkbox" :checked="chosen.includes(c.id)" @change="toggle(c.id)" />
          <span>{{ c.title }}</span>
        </label>
      </li>
      <li v-if="candidates.length === 0" class="gantt-picker__empty">
        {{ t('databases.gantt.noTasksFound') }}
      </li>
    </ul>
    <div class="gantt-picker__actions">
      <button type="button" class="btn-quiet" @click="emit('close')">
        {{ t('common.cancel') }}
      </button>
      <button type="button" class="btn-quiet btn-quiet--primary" @click="emit('save', chosen)">
        {{ t('databases.gantt.saveDependencies') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.gantt-picker {
  position: absolute;
  z-index: 20;
  width: 280px;
  padding: var(--space-3);
  background: var(--color-surface-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-dropdown);
}

.gantt-picker__title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-text-primary);
}

.gantt-picker__hint {
  margin: var(--space-1) 0 var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

.gantt-picker__search {
  width: 100%;
  padding: var(--space-1) var(--space-2);
  font: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.gantt-picker__search:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.gantt-picker__refusal {
  margin: var(--space-2) 0 0;
  padding: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-error);
  background: var(--color-error-subtle);
  border-radius: var(--radius-sm);
}

.gantt-picker__list {
  max-height: 220px;
  margin: var(--space-2) 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}

.gantt-picker__option {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 32px;
  padding: 0 var(--space-1);
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.gantt-picker__option:hover {
  background: var(--color-hover);
}

.gantt-picker__empty {
  padding: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}

.gantt-picker__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
</style>
