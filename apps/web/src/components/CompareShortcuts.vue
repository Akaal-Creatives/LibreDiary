<script setup lang="ts">
/** The whole-page choices of the compare screen, each with what it leaves out. */
import { useI18n } from 'vue-i18n';
import type { Shortcut } from '@/services/compare-blocks';

defineProps<{
  shortcuts: { mode: Shortcut; label: string; note: string }[];
  busy: boolean;
}>();

const emit = defineEmits<{ choose: [mode: Shortcut] }>();

const { t } = useI18n();
</script>

<template>
  <section class="shortcuts" :aria-label="t('compare.shortcutsLabel')">
    <div v-for="shortcut in shortcuts" :key="shortcut.mode" class="shortcut">
      <button
        type="button"
        class="button"
        :data-test="`shortcut-${shortcut.mode}`"
        :aria-describedby="`shortcut-note-${shortcut.mode}`"
        :disabled="busy"
        @click="emit('choose', shortcut.mode)"
      >
        {{ shortcut.label }}
      </button>
      <p
        :id="`shortcut-note-${shortcut.mode}`"
        class="note"
        :data-test="`shortcut-${shortcut.mode}-note`"
      >
        {{ shortcut.note }}
      </p>
    </div>
  </section>
</template>

<style scoped>
.shortcuts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
  gap: var(--space-3);
}

.note {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}

.button {
  min-height: 2.75rem;
  padding: var(--space-2) var(--space-4);
  font: inherit;
  color: var(--color-text-primary);
  text-align: start;
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
}

.button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
</style>
