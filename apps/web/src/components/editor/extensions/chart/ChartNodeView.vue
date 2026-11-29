<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { NodeViewWrapper } from '@tiptap/vue-3';
import { chartBlockConfigSchema } from '@librediary/shared';
import type { ChartBlockConfig } from '@librediary/shared';
import { useAuthStore } from '@/stores/auth';
import { useOrganizationsStore } from '@/stores/organizations';
import { useChartData } from './useChartData';
import { useChartCanvas } from './useChartCanvas';
import { buildChartSeries, chartConfigProblem, resolveChartProperties } from './chartSeries';
import type { ChartData } from './chartRenderer';
import ChartConfigForm from './ChartConfigForm.vue';
import ChartDataTable from './ChartDataTable.vue';
import ChartToolbar from './ChartToolbar.vue';
import ChartStateMessage from './ChartStateMessage.vue';

const props = defineProps<{
  node: { attrs: Record<string, unknown> };
  updateAttributes: (attrs: Record<string, unknown>) => void;
  editor: { isEditable: boolean };
}>();

const { t, locale } = useI18n();
const authStore = useAuthStore();
const organizationsStore = useOrganizationsStore();

// Node attrs come from the shared document, so parse them before use.
const config = computed<ChartBlockConfig | null>(() => {
  const parsed = chartBlockConfigSchema.safeParse(props.node.attrs);
  return parsed.success ? parsed.data : null;
});
const orgId = computed(() => authStore.currentOrganizationId);
const { database, view, rows, status, refreshFailed, reload } = useChartData(config, orgId);

const isConfigured = computed(() => !!config.value?.databaseId && !!config.value?.viewId);
const editing = ref(props.editor.isEditable && !isConfigured.value);
const showTable = ref(false);

const chartProperties = computed(() =>
  database.value && config.value ? resolveChartProperties(database.value, config.value) : null
);

const problem = computed(() =>
  status.value === 'ready' && config.value && chartProperties.value
    ? chartConfigProblem(config.value, chartProperties.value)
    : null
);

function personName(userId: string): string | null {
  return organizationsStore.members.find((m) => m.user.id === userId)?.user.name ?? null;
}

const chartData = computed<ChartData | null>(() => {
  if (status.value !== 'ready' || problem.value || !config.value || !chartProperties.value) {
    return null;
  }
  const ctx = { t, locale: locale.value, personName };
  const today = new Date().toISOString().slice(0, 10);
  return buildChartSeries(rows.value, config.value, chartProperties.value, ctx, today);
});

const hasData = computed(() => (chartData.value?.values.length ?? 0) > 0);
const showChart = computed(() => !editing.value && hasData.value && !showTable.value);
const sourceLabel = computed(() =>
  database.value && view.value ? `${database.value.name} / ${view.value.name}` : ''
);

const chartEl = ref<HTMLElement | null>(null);
const { renderFailed, exportFailed, exportPng, exportSvg } = useChartCanvas({
  el: chartEl,
  data: chartData,
  type: computed(() => config.value?.chartType ?? null),
  visible: showChart,
  fileName: computed(() => view.value?.name ?? database.value?.name ?? 'chart'),
});

/** The one message the body shows instead of (or under) the chart, if any. */
const stateMessage = computed<{ key: string; alert: boolean } | null>(() => {
  const byStatus: Record<string, string> = {
    unconfigured: 'chartBlock.notSetUp',
    loading: 'chartBlock.loading',
    'no-access': 'chartBlock.noAccess',
    'database-missing': 'chartBlock.databaseMissing',
    'view-missing': 'chartBlock.viewMissing',
    error: 'chartBlock.loadFailed',
  };
  if (!config.value) return { key: 'chartBlock.notSetUp', alert: false };
  const statusKey = byStatus[status.value];
  if (statusKey) return { key: statusKey, alert: status.value === 'error' };
  if (problem.value) return { key: problem.value, alert: true };
  if (!hasData.value) return { key: 'chartBlock.noRows', alert: false };
  if (renderFailed.value) return { key: 'chartBlock.renderFailed', alert: true };
  return null;
});

const ariaLabel = computed(() =>
  t('chartBlock.ariaLabel', {
    type: t(`chartBlock.type.${config.value?.chartType ?? 'bar'}`),
    source: sourceLabel.value,
  })
);

function save(next: ChartBlockConfig) {
  props.updateAttributes(next);
  editing.value = false;
}
</script>

<template>
  <NodeViewWrapper class="chart-block" data-drag-handle>
    <ChartToolbar
      :source-label="sourceLabel"
      :editing="editing"
      :has-data="hasData"
      :show-table="showTable"
      :is-configured="isConfigured"
      :editable="editor.isEditable"
      @toggle-table="showTable = !showTable"
      @export-png="exportPng"
      @export-svg="exportSvg"
      @refresh="reload"
      @edit="editing = true"
    />

    <ChartConfigForm
      v-if="editing"
      :initial="config"
      :org-id="orgId"
      :loaded-database="database"
      :can-cancel="isConfigured"
      @save="save"
      @cancel="editing = false"
    />

    <div v-else class="chart-body" contenteditable="false">
      <ChartStateMessage
        v-if="stateMessage"
        :message-key="stateMessage.key"
        :alert="stateMessage.alert"
        :retryable="status === 'error'"
        @retry="reload"
      />
      <div v-if="showChart" ref="chartEl" class="chart-canvas" role="img" :aria-label="ariaLabel" />
      <ChartDataTable v-if="showTable && chartData" :data="chartData" :caption="sourceLabel" />
      <p v-if="refreshFailed" class="chart-note" role="status">
        {{ t('chartBlock.refreshFailed') }}
      </p>
      <p v-if="exportFailed" class="chart-note" role="alert">{{ t('chartBlock.exportFailed') }}</p>
    </div>
  </NodeViewWrapper>
</template>

<style scoped>
.chart-block {
  width: 100%;
  margin: var(--space-2) 0;
  overflow: hidden;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.chart-body {
  padding: var(--space-3);
}

.chart-canvas {
  width: 100%;
  height: 320px;
}

.chart-note {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
}
</style>
