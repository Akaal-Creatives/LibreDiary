<script setup lang="ts">
/** One labelled select in the chart form: a placeholder row, then one row per item. */
const model = defineModel<string | null>({ required: true });

defineProps<{
  label: string;
  items: ReadonlyArray<{ id: string; name: string }>;
  placeholder: string;
  /** The placeholder is a real choice (for example "no grouping"), not only a prompt. */
  placeholderSelectable?: boolean;
  disabled?: boolean;
}>();

const emit = defineEmits<{ change: [] }>();

function onChange(event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  // The placeholder row has an empty value and stands for null.
  model.value = value === '' ? null : value;
  emit('change');
}
</script>

<template>
  <label class="chart-field">
    <span>{{ label }}</span>
    <select :value="model ?? ''" :disabled="disabled" @change="onChange">
      <option value="" :disabled="!placeholderSelectable">{{ placeholder }}</option>
      <option v-for="item in items" :key="item.id" :value="item.id">{{ item.name }}</option>
    </select>
  </label>
</template>
