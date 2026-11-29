<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  chartBlockConfigSchema,
  CHART_AGGREGATIONS,
  CHART_TYPES,
  DEFAULT_CHART_BLOCK_CONFIG,
} from '@librediary/shared';
import type { ChartBlockConfig, Database, DatabaseWithRelations } from '@librediary/shared';
import { databasesService } from '@/services';
import { CHART_DATE_TYPES } from './chartSeries';
import ChartSelectField from './ChartSelectField.vue';

const props = defineProps<{
  /** Current block config, or null for a new block. */
  initial: ChartBlockConfig | null;
  orgId: string | null;
  /** The database the block already loaded, reused to avoid a second fetch. */
  loadedDatabase: DatabaseWithRelations | null;
  canCancel: boolean;
}>();

const emit = defineEmits<{
  save: [config: ChartBlockConfig];
  cancel: [];
}>();

const { t } = useI18n();

const GROUPABLE_TYPES = new Set([
  'TEXT',
  'NUMBER',
  'SELECT',
  'MULTI_SELECT',
  'DATE',
  'CHECKBOX',
  'PERSON',
  'URL',
  'EMAIL',
  'PHONE',
  'CREATED_TIME',
  'CREATED_BY',
  'UPDATED_TIME',
  'UPDATED_BY',
  'FORMULA',
]);

const AGGREGATION_KEYS = {
  count: 'chartBlock.aggregationCount',
  sum: 'chartBlock.aggregationSum',
  avg: 'chartBlock.aggregationAvg',
} as const;

const draft = reactive<ChartBlockConfig>({ ...DEFAULT_CHART_BLOCK_CONFIG, ...props.initial });
const databaseOptions = ref<Database[]>([]);
const draftDatabase = shallowRef<DatabaseWithRelations | null>(null);
const formError = ref<string | null>(null);
const formLoading = ref(false);

async function loadDatabaseOptions(org: string) {
  formLoading.value = true;
  try {
    databaseOptions.value = (await databasesService.listDatabases(org)).databases;
    formError.value = null;
  } catch (err) {
    console.error('Chart block: could not list databases', err);
    formError.value = t('chartBlock.loadDatabasesFailed');
  } finally {
    formLoading.value = false;
  }
}

async function fetchDraftDatabase(org: string, id: string) {
  if (props.loadedDatabase?.id === id) return props.loadedDatabase;
  try {
    return (await databasesService.getDatabase(org, id)).database;
  } catch (err) {
    console.error('Chart block: could not load database for the form', err);
    formError.value = t('chartBlock.loadDatabasesFailed');
    return null;
  }
}

/** The user picked another database: every view and property choice is now stale. */
function onDatabaseChange() {
  draft.viewId = null;
  draft.groupByPropertyId = null;
  draft.valuePropertyId = null;
  draft.datePropertyId = null;
}

watch(
  () => draft.databaseId,
  async (id) => {
    draftDatabase.value = id && props.orgId ? await fetchDraftDatabase(props.orgId, id) : null;
    const firstView = draftDatabase.value?.views[0];
    if (!draft.viewId && firstView) draft.viewId = firstView.id;
  },
  { immediate: true }
);

if (props.orgId) void loadDatabaseOptions(props.orgId);

const draftProperties = computed(() =>
  [...(draftDatabase.value?.properties ?? [])].sort((a, b) => a.position - b.position)
);
const groupOptions = computed(() =>
  draftProperties.value.filter((p) => GROUPABLE_TYPES.has(p.type))
);
const numberOptions = computed(() => draftProperties.value.filter((p) => p.type === 'NUMBER'));
const dateOptions = computed(() =>
  draftProperties.value.filter((p) => CHART_DATE_TYPES.has(p.type))
);

const draftValid = computed(() => {
  if (!draft.databaseId || !draft.viewId) return false;
  if (draft.chartType === 'burndown') return !!draft.datePropertyId;
  return draft.aggregation === 'count' || !!draft.valuePropertyId;
});

function save() {
  if (!draftValid.value) return;
  const result = chartBlockConfigSchema.safeParse({ ...draft });
  if (!result.success) {
    // The form only offers valid choices, so this is a bug, not user error.
    throw new Error(`Chart block form produced an invalid config: ${result.error.message}`);
  }
  emit('save', result.data);
}
</script>

<template>
  <form class="chart-config" contenteditable="false" @submit.prevent="save">
    <ChartSelectField
      v-model="draft.databaseId"
      :label="t('chartBlock.database')"
      :items="databaseOptions"
      :placeholder="t('chartBlock.chooseDatabase')"
      :disabled="formLoading"
      @change="onDatabaseChange"
    />
    <ChartSelectField
      v-model="draft.viewId"
      :label="t('chartBlock.view')"
      :items="draftDatabase?.views ?? []"
      :placeholder="t('chartBlock.chooseView')"
      :disabled="!draftDatabase"
    />
    <label class="chart-field">
      <span>{{ t('chartBlock.chartType') }}</span>
      <select v-model="draft.chartType">
        <option v-for="type in CHART_TYPES" :key="type" :value="type">
          {{ t(`chartBlock.type.${type}`) }}
        </option>
      </select>
    </label>
    <template v-if="draft.chartType === 'burndown'">
      <ChartSelectField
        v-model="draft.datePropertyId"
        :label="t('chartBlock.dateProperty')"
        :items="dateOptions"
        :placeholder="t('chartBlock.chooseProperty')"
        :disabled="!draftDatabase"
      />
      <p class="chart-hint">{{ t('chartBlock.burndownHint') }}</p>
    </template>
    <template v-else>
      <ChartSelectField
        v-model="draft.groupByPropertyId"
        :label="t('chartBlock.groupBy')"
        :items="groupOptions"
        :placeholder="t('chartBlock.noGrouping')"
        placeholder-selectable
        :disabled="!draftDatabase"
      />
      <label class="chart-field">
        <span>{{ t('chartBlock.measure') }}</span>
        <select v-model="draft.aggregation">
          <option v-for="agg in CHART_AGGREGATIONS" :key="agg" :value="agg">
            {{ t(AGGREGATION_KEYS[agg]) }}
          </option>
        </select>
      </label>
      <ChartSelectField
        v-if="draft.aggregation !== 'count'"
        v-model="draft.valuePropertyId"
        :label="t('chartBlock.valueProperty')"
        :items="numberOptions"
        :placeholder="t('chartBlock.chooseProperty')"
        :disabled="!draftDatabase"
      />
    </template>
    <p v-if="formError" class="chart-error" role="alert">{{ formError }}</p>
    <div class="chart-form-actions">
      <button type="submit" class="btn-quiet btn-quiet--primary" :disabled="!draftValid">
        {{ t('chartBlock.save') }}
      </button>
      <button v-if="canCancel" type="button" class="btn-quiet" @click="emit('cancel')">
        {{ t('chartBlock.cancel') }}
      </button>
    </div>
  </form>
</template>

<style scoped>
.chart-config {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
  gap: var(--space-3);
  padding: var(--space-4);
}

.chart-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--color-text-secondary);
}

.chart-field :deep(select) {
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  background: var(--color-background);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.chart-field :deep(select:focus-visible) {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 1px;
}

.chart-hint,
.chart-error,
.chart-form-actions {
  grid-column: 1 / -1;
  margin: 0;
}

.chart-hint {
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}

.chart-error {
  font-size: var(--text-xs);
  color: var(--color-error);
}

.chart-form-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
