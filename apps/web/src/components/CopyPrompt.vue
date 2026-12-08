<script setup lang="ts">
/**
 * A copy of the page text that is not in the page: a held copy from this device, or text that
 * an outside client sent. The member gets a notice with one button, and the compare screen.
 * This component reads and writes nothing else: the parent says what the page holds now, and
 * receives the blocks that the member chose.
 */
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ComparePages from './ComparePages.vue';
import NoticeCard from './NoticeCard.vue';
import type { BlockEntry } from '@/services/content-merge';
import type { Choice, Shortcut } from '@/services/compare-blocks';

export interface PromptAnswer {
  /** The screen closes. */
  done: boolean;
  /** A line for the member, for example that part of the page changed meanwhile. */
  message?: string;
}

const props = defineProps<{
  bannerText: string;
  /** What the member sees as the name of the copy. */
  copyLabel: string;
  /** The blocks of the copy. */
  copy: BlockEntry[];
  /** The blocks of the page as it is now. Read when the screen opens. */
  pageNow: () => BlockEntry[];
  /** Lines to read before choosing. */
  notes?: string[];
  omitShortcut?: Shortcut;
  /** What the member sees as the name of the page. Absent: "The page now". */
  pageLabel?: string;
  /** Takes the chosen blocks, the blocks that the page had when the screen opened, and the node of each block. */
  apply: (
    chosen: string[],
    compared: string[],
    originals: ReadonlyMap<string, string>
  ) => Promise<PromptAnswer>;
}>();

const { t } = useI18n();

const open = ref(false);
const busy = ref(false);
const dismissed = ref(false);
const message = ref<string | null>(null);
const remembered = ref<ReadonlyMap<string, Choice>>(new Map());
const snapshot = ref<BlockEntry[]>([]);
let opener: HTMLElement | null = null;

const first = computed(() => ({
  label: props.pageLabel ?? t('heldCopy.pageNow'),
  blocks: snapshot.value.map((entry) => entry.key),
}));
const second = computed(() => ({
  label: props.copyLabel,
  blocks: props.copy.map((entry) => entry.key),
}));

function show(event: Event) {
  opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  snapshot.value = props.pageNow();
  message.value = null;
  open.value = true;
}

function close() {
  open.value = false;
  opener?.focus();
}

async function applyChoices(chosen: string[]) {
  if (busy.value) return;
  busy.value = true;
  message.value = null;
  try {
    const originals = new Map<string, string>();
    for (const entry of [...props.copy, ...snapshot.value]) originals.set(entry.key, entry.json);
    const answer = await props.apply(
      chosen,
      snapshot.value.map((entry) => entry.key),
      originals
    );
    message.value = answer.message ?? null;
    if (answer.done) open.value = false;
  } catch (error) {
    console.warn('Failed to use the choices:', error);
    message.value = t('heldCopy.failed');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <NoticeCard v-if="!dismissed" data-test="copy-prompt">
    <p>{{ bannerText }}</p>
    <p v-if="message && !open" data-test="prompt-message">{{ message }}</p>
    <template #actions>
      <button type="button" class="notice-button" data-test="open-compare" @click="show">
        {{ t('heldCopy.action') }}
      </button>
      <button type="button" class="notice-button" data-test="dismiss" @click="dismissed = true">
        {{ t('compare.bannerDismiss') }}
      </button>
    </template>
  </NoticeCard>
  <ComparePages
    v-if="open"
    :first="first"
    :second="second"
    :remembered="remembered"
    :busy="busy"
    :message="message"
    :intro="t('heldCopy.intro')"
    :notes="notes"
    :omit-shortcut="omitShortcut"
    @choices-change="remembered = $event"
    @apply="applyChoices"
    @cancel="close"
  />
</template>
