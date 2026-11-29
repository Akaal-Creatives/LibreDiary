<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useDatabasesStore } from '@/stores';
import type { DatabaseProperty } from '@librediary/shared';

// RECURRENCE: repeat on a schedule, or when a CHECKBOX / SELECT property is done
const props = defineProps<{
  property: DatabaseProperty;
}>();

const databasesStore = useDatabasesStore();

type SelectOption = { label: string; colour?: string };

const localCompletionPropertyId = ref(getInitialCompletion().propertyId);
const localCompletionValue = ref(getInitialCompletion().value);
const recurrenceError = ref<string | null>(null);

function getInitialCompletion(): { propertyId: string; value: string } {
  const config = props.property.config as Record<string, unknown> | null;
  return {
    propertyId: (config?.completionPropertyId as string | undefined) ?? '',
    value: (config?.completionValue as string | undefined) ?? '',
  };
}

const completionCandidates = computed(() =>
  databasesStore.sortedProperties.filter((p) => p.type === 'CHECKBOX' || p.type === 'SELECT')
);

const completionTarget = computed(() =>
  completionCandidates.value.find((p) => p.id === localCompletionPropertyId.value)
);

const isSelectTarget = computed(() => completionTarget.value?.type === 'SELECT');

const completionOptions = computed(() => {
  const config = completionTarget.value?.config as Record<string, unknown> | null | undefined;
  return ((config?.options as SelectOption[] | undefined) ?? []).map((o) => o.label);
});

function onCompletionPropertyChange() {
  localCompletionValue.value = '';
  // A SELECT needs its done option first; the save happens when it is chosen
  if (isSelectTarget.value) return;
  void saveCompletionConfig();
}

async function saveCompletionConfig() {
  const config: Record<string, unknown> = {
    ...((props.property.config as Record<string, unknown>) ?? {}),
  };
  delete config.completionPropertyId;
  delete config.completionValue;
  if (localCompletionPropertyId.value) {
    config.completionPropertyId = localCompletionPropertyId.value;
    if (isSelectTarget.value) {
      if (!localCompletionValue.value) return;
      config.completionValue = localCompletionValue.value;
    }
  }
  recurrenceError.value = null;
  try {
    await databasesStore.updateProperty(props.property.id, { config });
  } catch {
    recurrenceError.value = 'Could not save. Pick a checkbox, or a select and its done option.';
  }
}

watch(
  () => props.property,
  () => {
    localCompletionPropertyId.value = getInitialCompletion().propertyId;
    localCompletionValue.value = getInitialCompletion().value;
  }
);
</script>

<template>
  <div class="config-field">
    <label class="config-label" for="recurrence-completion-property">Make the next row</label>
    <select
      id="recurrence-completion-property"
      v-model="localCompletionPropertyId"
      class="config-type-select"
      @change="onCompletionPropertyChange"
    >
      <option value="">On a schedule</option>
      <option v-for="p in completionCandidates" :key="p.id" :value="p.id">
        When "{{ p.name }}" is done
      </option>
    </select>
  </div>

  <div v-if="isSelectTarget" class="config-field">
    <label class="config-label" for="recurrence-completion-value">Done option</label>
    <select
      id="recurrence-completion-value"
      v-model="localCompletionValue"
      class="config-type-select"
      @change="saveCompletionConfig"
    >
      <option value="" disabled>Choose an option</option>
      <option v-for="label in completionOptions" :key="label" :value="label">
        {{ label }}
      </option>
    </select>
  </div>

  <div class="config-field">
    <p v-if="recurrenceError" class="config-hint config-error" role="alert">
      {{ recurrenceError }}
    </p>
    <span class="config-hint">
      Click a cell in this column to set how a row repeats. Pick a preset, or type a rule such as
      FREQ=WEEKLY;BYDAY=MO,WE,FR.
      <template v-if="localCompletionPropertyId">
        When a row is marked done, the next row is made once, with the same values.
      </template>
      <template v-else>A copy of the row is made on each date.</template>
    </span>
  </div>
</template>
