<script setup lang="ts">
/** One difference of the compare screen: the two sides, and the choice for it. */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import CompareBlock from './CompareBlock.vue';
import {
  blockText,
  inlineDiff,
  type Choice,
  type CompareDifference,
  type TextPart,
} from '@/services/compare-blocks';

const props = defineProps<{
  difference: CompareDifference;
  total: number;
  firstLabel: string;
  secondLabel: string;
  choice: Choice | null;
  isNew: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{ choose: [choice: Choice] }>();

const { t } = useI18n();

const sides = computed(() => [
  {
    side: 'first' as const,
    label: props.firstLabel,
    blocks: props.difference.first,
    other: props.difference.second,
  },
  {
    side: 'second' as const,
    label: props.secondLabel,
    blocks: props.difference.second,
    other: props.difference.first,
  },
]);

/** Words that only one side has, for a difference with the same number of blocks on each side. */
function wordParts(side: 'first' | 'second', index: number): TextPart[] | null {
  const { first, second } = props.difference;
  if (first.length !== second.length) return null;
  const pair = inlineDiff(blockText(first[index]!), blockText(second[index]!));
  return pair ? pair[side] : null;
}

const titleId = computed(() => `difference-${props.difference.id}`);
const group = computed(() => `choice-${props.difference.id}`);
</script>

<template>
  <section class="difference" data-test="difference" :aria-labelledby="titleId">
    <h3 :id="titleId" class="difference-title">
      {{ t('compare.differenceOf', { number: difference.id + 1, total }) }}
      <span v-if="isNew" class="new">{{ t('compare.newDifference') }}</span>
    </h3>
    <div role="radiogroup" :aria-labelledby="titleId">
      <div class="sides">
        <div v-for="item in sides" :key="item.side" class="side">
          <h4 class="side-label">{{ item.label }}</h4>
          <div class="side-body">
            <p v-if="item.blocks.length === 0" class="empty">{{ t('compare.nothingHere') }}</p>
            <template v-else>
              <p v-if="item.other.length === 0" class="only">{{ t('compare.onlyHere') }}</p>
              <CompareBlock
                v-for="(block, index) in item.blocks"
                :key="index"
                :block="block"
                :parts="wordParts(item.side, index)"
              />
            </template>
          </div>
          <label class="choice">
            <input
              type="radio"
              :name="group"
              :value="item.side"
              :checked="choice === item.side"
              :disabled="busy"
              @change="emit('choose', item.side)"
            />
            <span>
              {{ t('compare.keepThis') }}
              <span class="visually-hidden">: {{ item.label }}</span>
            </span>
          </label>
        </div>
      </div>
      <label class="choice choice-both">
        <input
          type="radio"
          :name="group"
          value="both"
          :checked="choice === 'both'"
          :disabled="busy"
          @change="emit('choose', 'both')"
        />
        <span>
          {{ t('compare.keepBoth') }}
          <span class="note">
            {{ t('compare.keepBothHint', { first: firstLabel, second: secondLabel }) }}
          </span>
        </span>
      </label>
    </div>
  </section>
</template>

<style scoped>
.difference {
  padding: var(--space-4);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-lg);
}

.difference-title {
  margin: 0 0 var(--space-3);
  font-size: var(--text-lg);
}

.note {
  display: block;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.choice input:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.new {
  padding: var(--space-1) var(--space-2);
  margin-inline-start: var(--space-2);
  font-size: var(--text-sm);
  background: var(--color-warning-subtle);
  border-radius: var(--radius-sm);
}

.sides {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-4);
}

.side {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.side-label {
  margin: 0;
  font-size: var(--text-base);
}

.side-body {
  flex: 1;
  padding: var(--space-3);
  overflow-wrap: anywhere;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
}

.empty,
.only {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.choice {
  display: flex;
  gap: var(--space-2);
  align-items: flex-start;
  min-height: 2.75rem;
  padding: var(--space-2) 0;
  cursor: pointer;
}

.choice input {
  flex: none;
  width: 1.25rem;
  height: 1.25rem;
  margin-top: var(--space-1);
  accent-color: var(--color-accent);
}

.choice-both {
  margin-top: var(--space-2);
}

@media (max-width: 48rem) {
  .sides {
    grid-template-columns: 1fr;
  }
}
</style>
