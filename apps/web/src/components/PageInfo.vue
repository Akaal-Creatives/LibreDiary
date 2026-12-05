<script setup lang="ts">
defineProps<{
  /** When the page was last edited, ready to read; null when unknown. */
  edited: string | null;
  /** People editing now; null when not connected. */
  editing: number | null;
  encrypted: boolean;
}>();
</script>

<template>
  <div class="page-info">
    <span v-if="edited" class="info-item"> Edited {{ edited }} </span>
    <!-- Collaboration status -->
    <span v-if="editing !== null" class="info-item collab-status">
      <span class="collab-dot"></span>
      {{ editing }} editing
    </span>
    <!-- E2EE badge -->
    <span v-if="encrypted" class="info-item encrypted-badge" title="End-to-end encrypted">
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
        <rect x="2.5" y="5.5" width="7" height="5" rx="1" stroke="currentColor" stroke-width="1" />
        <path
          d="M4 5.5V4a2 2 0 0 1 4 0v1.5"
          stroke="currentColor"
          stroke-width="1"
          stroke-linecap="round"
        />
      </svg>
      Encrypted
    </span>
  </div>
</template>

<style scoped>
.page-info {
  display: flex;
  gap: var(--space-4);
  align-items: center;
}

.info-item {
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
}

.collab-status {
  display: flex;
  gap: var(--space-1);
  align-items: center;
}

.encrypted-badge {
  display: flex;
  gap: 3px;
  align-items: center;
  color: #7c6bc4;
}

.collab-dot {
  width: 6px;
  height: 6px;
  background: var(--color-success);
  border-radius: 50%;
  animation: pulse 2s infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.5;
  }
}
</style>
