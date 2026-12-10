<script setup lang="ts">
/**
 * Two copies of a page, side by side, with the differences only. The member keeps one
 * side or both for each difference, and nothing is chosen for them (decision D-20).
 * This component holds the screen and the choices. It reads and writes nothing else: it
 * gets two lists of blocks and two labels, and gives back the blocks of the page.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import CompareDifference from './CompareDifference.vue';
import ComparePreview from './ComparePreview.vue';
import CompareShortcuts from './CompareShortcuts.vue';
import { trapFocus } from '@/utils/trapFocus';
import {
  compareItems,
  differenceSignature,
  differencesOf,
  leftOutBy,
  resolveChoices,
  shortcutChoices,
  wordCount,
  type Choice,
  type Shortcut,
} from '@/services/compare-blocks';

interface Copy {
  /** What the member sees as the name of the copy. */
  label: string;
  blocks: string[];
}

const props = defineProps<{
  first: Copy;
  second: Copy;
  /** Choices made earlier, by the signature of the difference. */
  remembered?: ReadonlyMap<string, Choice>;
  /** A request is running. */
  busy?: boolean;
  /** Something for the member to read, for example that a request failed. */
  message?: string | null;
  /** Words that replace the usual lines under the title, for a copy that is not a full page. */
  intro?: string;
  /** More lines to read before choosing, for example that a copy is only part of the page. */
  notes?: string[];
  /** A whole-page shortcut that is not offered, because it would remove most of the page. */
  omitShortcut?: Shortcut;
}>();

const emit = defineEmits<{
  apply: [blocks: string[]];
  cancel: [];
  'choices-change': [choices: Map<string, Choice>];
}>();

const { t } = useI18n();

/** The differences that show before "Show more". A display size, not a limit. */
const PAGE_SIZE = 25;

// The blocks, not the props objects: the parent builds those again after every click
const firstBlocks = computed(() => props.first.blocks);
const secondBlocks = computed(() => props.second.blocks);
const items = computed(() => compareItems(firstBlocks.value, secondBlocks.value));
const differences = computed(() => differencesOf(items.value));
const total = computed(() => differences.value.length);

const choices = ref<(Choice | null)[]>([]);
const isNew = ref<boolean[]>([]);
const shown = ref(PAGE_SIZE);
const showPreview = ref(false);

watch(
  items,
  () => {
    const remembered = props.remembered;
    choices.value = differences.value.map(
      (difference) => remembered?.get(differenceSignature(difference)) ?? null
    );
    isNew.value = differences.value.map(
      (difference) =>
        !!remembered && remembered.size > 0 && !remembered.has(differenceSignature(difference))
    );
  },
  { immediate: true }
);

function remember() {
  const map = new Map<string, Choice>();
  differences.value.forEach((difference, index) => {
    const choice = choices.value[index];
    if (choice) map.set(differenceSignature(difference), choice);
  });
  emit('choices-change', map);
}

function choose(id: number, choice: Choice) {
  choices.value[id] = choice;
  isNew.value[id] = false;
  remember();
}

function chooseAll(mode: Shortcut) {
  choices.value = shortcutChoices(items.value, mode);
  isNew.value = isNew.value.map(() => false);
  remember();
}

const left = computed(() => choices.value.filter((choice) => !choice).length);
const complete = computed(() => left.value === 0);
const result = computed(() => (complete.value ? resolveChoices(items.value, choices.value) : null));
const emptyResult = computed(() => result.value !== null && result.value.length === 0);
const canApply = computed(() => complete.value && !emptyResult.value && !props.busy);

const status = computed(() => {
  if (!complete.value) return t('compare.left', { count: left.value }, left.value);
  return emptyResult.value ? t('compare.emptyResult') : t('compare.allChosen');
});

const previewLabel = computed(() =>
  showPreview.value ? t('compare.hidePreview') : t('compare.showPreview')
);
const applyLabel = computed(() => (props.busy ? t('compare.applying') : t('compare.apply')));

const sizes = computed(() => ({
  first: wordCount(props.first.blocks),
  second: wordCount(props.second.blocks),
}));

function leavesOut(mode: Shortcut): string {
  const count = leftOutBy(items.value, mode);
  return count === 0 ? t('compare.leavesNothingOut') : t('compare.leavesOut', { count }, count);
}

const shortcuts = computed(() =>
  (
    [
      ['first', t('compare.keepAllOf', { label: props.first.label })],
      ['second', t('compare.keepAllOf', { label: props.second.label })],
      ['both', t('compare.keepBothAll')],
    ] as const
  )
    .filter(([mode]) => mode !== props.omitShortcut)
    .map(([mode, label]) => ({ mode, label, note: leavesOut(mode) }))
);

const visible = computed(() => {
  let seen = 0;
  const cut: typeof items.value = [];
  for (const item of items.value) {
    if (item.kind === 'difference') {
      if (seen >= shown.value) break;
      seen++;
    }
    cut.push(item);
  }
  return cut;
});
const hidden = computed(() => total.value - Math.min(total.value, shown.value));

function apply() {
  if (!canApply.value || !result.value) return;
  emit('apply', result.value);
}

const heading = ref<HTMLElement | null>(null);
const panel = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;

onMounted(async () => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  await nextTick();
  heading.value?.focus();
});
onBeforeUnmount(() => previousFocus?.focus());

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation();
    emit('cancel');
    return;
  }
  trapFocus(event, panel.value ?? undefined);
}

const introText = computed(() => props.intro ?? t('compare.intro'));
const noteList = computed(() => props.notes ?? []);

const copyName = (side: 'first' | 'second') =>
  side === 'first' ? props.first.label : props.second.label;
</script>

<template>
  <div
    class="compare"
    role="dialog"
    aria-modal="true"
    aria-labelledby="compare-title"
    aria-describedby="compare-intro"
    @keydown="onKeydown"
  >
    <div ref="panel" class="compare-panel">
      <header class="compare-header">
        <h2 id="compare-title" ref="heading" tabindex="-1" class="compare-title">
          {{ t('compare.title') }}
        </h2>
        <p id="compare-intro">{{ introText }}</p>
        <p v-for="note in noteList" :key="note" class="compare-safe" data-test="compare-note">
          {{ note }}
        </p>
        <p class="compare-safe">{{ t('compare.safeNote') }}</p>
      </header>

      <section class="copies" :aria-label="t('compare.copiesLabel')">
        <div v-for="side in ['first', 'second'] as const" :key="side" class="copy-card">
          <strong>{{ copyName(side) }}</strong>
          <span class="copy-size">{{ t('compare.words', { count: sizes[side] }) }}</span>
        </div>
      </section>

      <CompareShortcuts
        v-if="total > 0"
        :shortcuts="shortcuts"
        :busy="busy ?? false"
        @choose="chooseAll"
      />

      <p class="status" role="status" aria-live="polite" data-test="status">{{ status }}</p>
      <p v-if="message" class="message" role="alert" data-test="message">{{ message }}</p>

      <ol class="differences">
        <template v-for="(item, position) in visible" :key="position">
          <li v-if="item.kind === 'same'" class="same">
            {{ t('compare.same', { count: item.blocks.length }, item.blocks.length) }}
          </li>
          <li v-else>
            <CompareDifference
              :difference="item"
              :total="total"
              :first-label="first.label"
              :second-label="second.label"
              :choice="choices[item.id] ?? null"
              :is-new="isNew[item.id] ?? false"
              :busy="busy ?? false"
              @choose="choose(item.id, $event)"
            />
          </li>
        </template>
      </ol>

      <button
        v-if="hidden > 0"
        type="button"
        class="button"
        data-test="show-more"
        @click="shown += PAGE_SIZE"
      >
        {{ t('compare.showMore', { count: hidden }) }}
      </button>

      <ComparePreview v-if="showPreview" :blocks="result" />

      <footer class="actions">
        <button
          type="button"
          class="button"
          data-test="toggle-preview"
          :aria-expanded="showPreview"
          @click="showPreview = !showPreview"
        >
          {{ previewLabel }}
        </button>
        <span class="spacer" />
        <button
          type="button"
          class="button"
          data-test="cancel"
          :disabled="busy"
          @click="emit('cancel')"
        >
          {{ t('compare.cancel') }}
        </button>
        <button
          type="button"
          class="button primary"
          data-test="apply"
          :disabled="!canApply"
          @click="apply"
        >
          {{ applyLabel }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.compare {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: var(--space-4);
  overflow-y: auto;
  background: var(--color-surface-sunken);
}

.compare-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  width: 100%;
  max-width: 72rem;
  padding: var(--space-6);
  color: var(--color-text-primary);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
}

.compare-title {
  margin: 0 0 var(--space-2);
  font-size: var(--text-2xl);
}

.compare-title:focus-visible,
.button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.compare-header p {
  margin: var(--space-1) 0;
  font-size: var(--text-base);
}

.compare-safe {
  font-weight: 600;
}

.copies {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
  gap: var(--space-3);
}

.copy-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3) var(--space-4);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
}

.copy-size {
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.status {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: var(--space-2) var(--space-3);
  margin: 0;
  font-weight: 600;
  background: var(--color-accent-subtle);
  border-radius: var(--radius-md);
}

.message {
  padding: var(--space-3);
  margin: 0;
  background: var(--color-error-subtle);
  border-radius: var(--radius-md);
}

.differences {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: 0;
  margin: 0;
  list-style: none;
}

.same {
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}

.spacer {
  flex: 1;
}

.button {
  display: inline-flex;
  gap: var(--space-2);
  align-items: center;
  min-height: 2.75rem;
  padding: var(--space-2) var(--space-4);
  font: inherit;
  color: var(--color-text-primary);
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
}

.button.primary {
  color: var(--color-text-inverse);
  background: var(--color-accent-solid);
  border-color: var(--color-accent-solid);
}

.button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

@media (max-width: 48rem) {
  .compare {
    padding: 0;
  }

  .compare-panel {
    padding: var(--space-4);
    border-radius: 0;
  }

  .actions .button {
    flex: 1 1 100%;
    justify-content: center;
  }

  .spacer {
    display: none;
  }
}
</style>
