<script setup lang="ts">
import { useI18n } from 'vue-i18n';

defineProps<{
  sourceLabel: string;
  /** The config form is open, so the actions are hidden. */
  editing: boolean;
  hasData: boolean;
  showTable: boolean;
  isConfigured: boolean;
  editable: boolean;
}>();

const emit = defineEmits<{
  toggleTable: [];
  exportPng: [];
  exportSvg: [];
  refresh: [];
  edit: [];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="block-toolbar" contenteditable="false">
    <div class="block-toolbar__title">
      <span class="block-toolbar__label">{{ t('chartBlock.label') }}</span>
      <span v-if="sourceLabel" class="block-toolbar__source">{{ sourceLabel }}</span>
    </div>
    <div v-if="!editing" class="block-toolbar__actions">
      <template v-if="hasData">
        <button
          type="button"
          class="btn-quiet"
          :aria-pressed="showTable"
          @click="emit('toggleTable')"
        >
          {{ showTable ? t('chartBlock.showChart') : t('chartBlock.showTable') }}
        </button>
        <template v-if="!showTable">
          <button type="button" class="btn-quiet" @click="emit('exportPng')">
            {{ t('chartBlock.exportPng') }}
          </button>
          <button type="button" class="btn-quiet" @click="emit('exportSvg')">
            {{ t('chartBlock.exportSvg') }}
          </button>
        </template>
      </template>
      <button v-if="isConfigured" type="button" class="btn-quiet" @click="emit('refresh')">
        {{ t('chartBlock.refresh') }}
      </button>
      <button v-if="editable" type="button" class="btn-quiet" @click="emit('edit')">
        {{ t('chartBlock.edit') }}
      </button>
    </div>
  </div>
</template>
