<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { ChartData } from './chartRenderer';

defineProps<{ data: ChartData; caption: string }>();

const { t } = useI18n();
</script>

<template>
  <table class="chart-table">
    <caption>
      {{
        caption
      }}
    </caption>
    <thead>
      <tr>
        <th scope="col">{{ t('chartBlock.tableGroup') }}</th>
        <th scope="col">{{ data.seriesName }}</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="(label, i) in data.labels" :key="i">
        <th scope="row">{{ label }}</th>
        <td>{{ data.values[i] }}</td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
.chart-table {
  width: 100%;
  font-size: var(--text-sm);
  color: var(--color-text-primary);
  border-collapse: collapse;
}

.chart-table caption {
  padding-bottom: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  text-align: left;
}

.chart-table th,
.chart-table td {
  padding: var(--space-1) var(--space-2);
  text-align: left;
  border-bottom: 1px solid var(--color-border);
}

.chart-table thead th {
  font-weight: 500;
  color: var(--color-text-secondary);
}

.chart-table tbody th {
  font-weight: 400;
}

.chart-table td {
  font-variant-numeric: tabular-nums;
  text-align: right;
}
</style>
