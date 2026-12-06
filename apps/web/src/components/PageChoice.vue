<script lang="ts">
/** Pages whose notice the member closed in this visit of the app. */
const closed = new Set<string>();

/** Show the notices again (a test, or a new visit). */
export function resetChoiceBanner(): void {
  closed.clear();
}
</script>

<script setup lang="ts">
/**
 * What a page that waits for a choice shows. A member who can edit gets a notice with one
 * button, and the compare screen. A member who can only read gets a line of words and no
 * action. The choice is made through `page-choice`, which stores both copies first.
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Schema } from '@tiptap/pm/model';
import ChoiceNotice from './ChoiceNotice.vue';
import ComparePages from './ComparePages.vue';
import { applyChoice, loadCopies, type ChoiceContext } from '@/services/page-choice';
import { isAdoptionOff } from '@/services/page-adoption';
import { useToast } from '@/composables/useToast';
import type { Choice } from '@/services/compare-blocks';

const props = defineProps<{
  orgId: string;
  pageId: string;
  /** The saved text as the page shows it. */
  html: string;
  revision: number;
  schema: Schema | null;
  syncState: 'LEGACY' | 'SYNCED' | 'NEEDS_CHOICE';
  /** The member can edit the page, and the page is not locked. */
  canChoose: boolean;
  /** The server says the member can only read the page. */
  readOnly: boolean;
  savedAt?: string | null;
  savedBy?: string | null;
  /** Waits until text that was typed on the page has been sent. */
  prepare?: () => Promise<void>;
}>();

const emit = defineEmits<{ reload: []; applied: [] }>();

const { t, locale } = useI18n();

type Screen =
  { kind: 'closed' } | { kind: 'loading' } | { kind: 'open'; saved: string[]; older: string[] };

const screen = ref<Screen>({ kind: 'closed' });
const busy = ref(false);
// The copies cannot be compared here: there is no screen to open, only a notice to close
const blocked = ref(false);
const message = ref<string | null>(null);
const remembered = ref<ReadonlyMap<string, Choice>>(new Map());
const dismissed = ref(closed.has(props.pageId));
let opener: HTMLElement | null = null;

const waiting = computed(() => props.syncState === 'NEEDS_CHOICE');
const showBanner = computed(
  () => waiting.value && props.canChoose && !dismissed.value && !isAdoptionOff()
);
const canOpen = computed(() => showBanner.value && !blocked.value);
const showViewerNotice = computed(() => waiting.value && props.readOnly);

const savedLabel = computed(() => {
  if (!props.savedAt) return t('compare.savedText');
  const date = new Intl.DateTimeFormat(locale.value, { dateStyle: 'long' }).format(
    new Date(props.savedAt)
  );
  return props.savedBy
    ? t('compare.savedTextBy', { date, name: props.savedBy })
    : t('compare.savedTextOn', { date });
});

const firstCopy = computed(() => ({
  label: savedLabel.value,
  blocks: screen.value.kind === 'open' ? screen.value.saved : [],
}));
const secondCopy = computed(() => ({
  label: t('compare.olderCopy'),
  blocks: screen.value.kind === 'open' ? screen.value.older : [],
}));

const context = (): ChoiceContext | null =>
  props.schema
    ? {
        orgId: props.orgId,
        pageId: props.pageId,
        schema: props.schema,
        html: props.html,
        revision: props.revision,
      }
    : null;

async function load(): Promise<void> {
  const current = context();
  if (!current) return;
  const loaded = await loadCopies(current);
  switch (loaded.kind) {
    case 'ready':
      screen.value = { kind: 'open', saved: loaded.saved, older: loaded.older };
      return;
    case 'not-different':
      screen.value = { kind: 'closed' };
      blocked.value = true;
      message.value = t('compare.notEqual');
      return;
    case 'conflict':
      // The page changed since it was read: read it again, and come back with the new revision
      emit('reload');
      return;
    case 'skipped':
      screen.value = { kind: 'closed' };
      blocked.value = loaded.reason !== 'off';
      message.value = t('compare.unavailable');
      return;
    default: {
      const unknown: never = loaded;
      throw new Error(`Unknown answer ${JSON.stringify(unknown)}`);
    }
  }
}

async function open(event: Event) {
  opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  message.value = null;
  screen.value = { kind: 'loading' };
  try {
    // Text that was typed a moment ago is sent first, so that the copies are current
    await props.prepare?.();
    await load();
  } catch (error) {
    console.warn('Failed to read the two copies:', error);
    screen.value = { kind: 'closed' };
    message.value = t('compare.unavailable');
  }
}

function cancel() {
  screen.value = { kind: 'closed' };
  message.value = null;
  opener?.focus();
}

function dismiss() {
  closed.add(props.pageId);
  dismissed.value = true;
}

async function apply(blocks: string[]) {
  const current = context();
  if (!current || busy.value) return;
  busy.value = true;
  message.value = null;
  try {
    const result = await applyChoice(current, blocks);
    switch (result.kind) {
      case 'applied':
        screen.value = { kind: 'closed' };
        useToast().success(t('compare.done'));
        emit('applied');
        return;
      case 'conflict':
        message.value = t('compare.changedWhileOpen');
        emit('reload');
        return;
      case 'locked':
        message.value = t('pageBody.locked');
        return;
      case 'unreadable':
        message.value = t('compare.cannotRead');
        return;
      case 'skipped':
        message.value = t('compare.unavailable');
        return;
      default: {
        const unknown: never = result;
        throw new Error(`Unknown answer ${JSON.stringify(unknown)}`);
      }
    }
  } catch (error) {
    console.warn('Failed to save the choice:', error);
    message.value = t('compare.failed');
  } finally {
    busy.value = false;
  }
}

// The page came back with a new revision while the screen was open: read the copies again
watch(
  () => props.revision,
  async () => {
    if (screen.value.kind !== 'open' || busy.value || !waiting.value) return;
    message.value = t('compare.changedWhileOpen');
    try {
      await load();
    } catch (error) {
      console.warn('Failed to read the two copies again:', error);
      message.value = t('compare.unavailable');
    }
  }
);

// Another member chose first: the page is live now
watch(waiting, (isWaiting) => {
  if (isWaiting) return;
  const wasOpen = screen.value.kind !== 'closed';
  screen.value = { kind: 'closed' };
  message.value = null;
  blocked.value = false;
  if (wasOpen) useToast().info(t('compare.chosenElsewhere'));
});
</script>

<template>
  <div v-if="showViewerNotice" class="choice-notice" role="status">
    <p>{{ t('compare.viewerNotice') }}</p>
  </div>
  <ChoiceNotice
    v-else
    :show-banner="showBanner"
    :can-open="canOpen"
    :loading="screen.kind === 'loading'"
    :message="message"
    @open="open"
    @dismiss="dismiss"
  />
  <ComparePages
    v-if="screen.kind === 'open'"
    :first="firstCopy"
    :second="secondCopy"
    :remembered="remembered"
    :busy="busy"
    :message="message"
    @choices-change="remembered = $event"
    @apply="apply"
    @cancel="cancel"
  />
</template>
