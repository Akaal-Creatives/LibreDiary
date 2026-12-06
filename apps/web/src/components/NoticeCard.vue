<script setup lang="ts">
/**
 * A notice with words and, below them, the actions that go with it. The buttons in the
 * `actions` slot take the class `notice-button`.
 */
</script>

<template>
  <div class="notice-card" role="status">
    <slot />
    <div v-if="$slots.actions" class="notice-actions">
      <slot name="actions" />
    </div>
  </div>
</template>

<style scoped>
.notice-card {
  padding: var(--space-4);
  margin: 0 var(--space-4) var(--space-4);
  font-size: var(--text-base);
  color: var(--color-text-primary);
  background: var(--color-warning-subtle);
  border-radius: var(--radius-md);
}

.notice-card :slotted(p) {
  margin: 0;
}

.notice-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
  margin-top: var(--space-2);
}

.notice-actions :slotted(.notice-button) {
  padding: var(--space-3) var(--space-5);
  font: inherit;
  color: var(--color-text-primary);
  cursor: pointer;
  background: var(--color-surface);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  min-block-size: 2.75rem;
}

.notice-actions :slotted(.notice-button:focus-visible) {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
