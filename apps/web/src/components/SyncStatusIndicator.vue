<script setup lang="ts">
import { computed } from 'vue';
import { useSyncStore } from '@/stores';

const syncStore = useSyncStore();

/** Which mark goes before the text: motion only while work is on its way. */
const mark = computed(() => {
  switch (syncStore.headerState) {
    case 'syncing':
    case 'pending':
    case 'saving':
      return 'dot';
    case 'synced':
      return 'check';
    case 'offline':
    case 'conflict':
    case 'error':
      return syncStore.headerState;
    case 'idle':
      return null;
    default: {
      const never: never = syncStore.headerState;
      throw new Error(`Unknown sync state: ${String(never)}`);
    }
  }
});
</script>

<template>
  <div class="sync-live" role="status" aria-live="polite">
    <Transition name="sync-fade" mode="out-in">
      <div
        v-if="mark"
        :key="syncStore.headerState"
        class="sync-indicator"
        :class="`sync-${syncStore.headerState}`"
        :title="syncStore.headerMessage"
        data-testid="sync-indicator"
      >
        <div v-if="mark === 'dot'" class="sync-dot">
          <span class="dot-core"></span>
          <span class="dot-ring"></span>
          <span class="dot-ring dot-ring-outer"></span>
        </div>

        <div v-else-if="mark === 'check'" class="sync-check">
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            class="check-icon"
            aria-hidden="true"
          >
            <path
              d="M2.5 7.5L5.5 10.5L11.5 3.5"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="check-path"
            />
          </svg>
        </div>

        <!-- Offline: still, nothing is moving -->
        <svg
          v-else-if="mark === 'offline'"
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          class="sync-icon"
          aria-hidden="true"
        >
          <path
            d="M4 10.5h5.75a2.25 2.25 0 0 0 .4-4.46A3.5 3.5 0 0 0 3.6 6.1 2.2 2.2 0 0 0 4 10.5Z"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linejoin="round"
          />
          <path d="M2 2l10 10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" />
        </svg>

        <!-- Conflict: an overwritten value to look at -->
        <svg
          v-else-if="mark === 'conflict'"
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          class="sync-icon"
          aria-hidden="true"
        >
          <path
            d="M4 2.5v6M10 5.5v6M4 8.5c0 1.5 1.5 2 3 2h3"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
          />
          <circle cx="4" cy="2.5" r="1" fill="currentColor" />
          <circle cx="10" cy="5.5" r="1" fill="currentColor" />
        </svg>

        <div v-else class="sync-error-icon" role="alert">
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            class="error-icon"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.5" />
            <path d="M7 4V7.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            <circle cx="7" cy="10" r="0.75" fill="currentColor" />
          </svg>
        </div>

        <span class="sync-text">{{ syncStore.headerMessage }}</span>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* ===========================================
   SYNC STATUS INDICATOR
   Organic minimalism - breathing, alive, unobtrusive
   =========================================== */

.sync-indicator {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-full);
  transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
}

.sync-text {
  font-size: 0.6875rem;
  font-weight: 500;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

/* Pending/Saving/Syncing State - Breathing Dot */
.sync-pending,
.sync-saving,
.sync-syncing {
  color: var(--color-accent-text);
  background: color-mix(in srgb, var(--color-accent, #6b8f71) 8%, transparent);
}

.sync-dot {
  position: relative;
  width: 10px;
  height: 10px;
}

.dot-core {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 4px;
  height: 4px;
  background: currentColor;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  animation: breathe-core 2s ease-in-out infinite;
}

.dot-ring {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 10px;
  height: 10px;
  border: 1px solid currentColor;
  border-radius: 50%;
  opacity: 0.4;
  transform: translate(-50%, -50%);
  animation: breathe-ring 2s ease-in-out infinite;
}

.dot-ring-outer {
  width: 16px;
  height: 16px;
  opacity: 0.15;
  animation: breathe-ring-outer 2s ease-in-out infinite;
}

@keyframes breathe-core {
  0%,
  100% {
    transform: translate(-50%, -50%) scale(1);
    opacity: 1;
  }
  50% {
    transform: translate(-50%, -50%) scale(1.3);
    opacity: 0.7;
  }
}

@keyframes breathe-ring {
  0%,
  100% {
    transform: translate(-50%, -50%) scale(1);
    opacity: 0.4;
  }
  50% {
    transform: translate(-50%, -50%) scale(1.15);
    opacity: 0.25;
  }
}

@keyframes breathe-ring-outer {
  0%,
  100% {
    transform: translate(-50%, -50%) scale(1);
    opacity: 0.15;
  }
  50% {
    transform: translate(-50%, -50%) scale(1.2);
    opacity: 0.08;
  }
}

/* Offline State - still: nothing is moving */
.sync-offline {
  color: var(--color-text-secondary);
  background: color-mix(in srgb, var(--color-text-secondary) 8%, transparent);
}

/* Conflict State - stays until the user looks at the cell */
.sync-conflict {
  color: var(--color-warning-text);
  background: var(--color-warning-subtle);
}

.sync-icon {
  flex-shrink: 0;
}

/* Synced State - Blooming Checkmark */
.sync-synced {
  color: var(--color-accent-text);
  background: color-mix(in srgb, var(--color-accent, #6b8f71) 8%, transparent);
}

.sync-check {
  display: flex;
  align-items: center;
  justify-content: center;
}

.check-icon {
  animation: check-bloom 0.4s cubic-bezier(0.34, 1.56, 0.64, 1) forwards;
}

.check-path {
  stroke-dasharray: 20;
  stroke-dashoffset: 20;
  animation: check-draw 0.4s ease-out 0.1s forwards;
}

@keyframes check-bloom {
  0% {
    transform: scale(0.5);
    opacity: 0;
  }
  100% {
    transform: scale(1);
    opacity: 1;
  }
}

@keyframes check-draw {
  to {
    stroke-dashoffset: 0;
  }
}

/* Error State - Gentle Pulse */
.sync-error {
  color: var(--color-error, #c75050);
  background: color-mix(in srgb, var(--color-error, #c75050) 8%, transparent);
}

.error-icon {
  animation: error-pulse 2s ease-in-out infinite;
}

@keyframes error-pulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.05);
    opacity: 0.8;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sync-indicator,
  .dot-core,
  .dot-ring,
  .check-icon,
  .check-path,
  .error-icon,
  .sync-fade-enter-active,
  .sync-fade-leave-active {
    animation: none;
    transition: none;
  }

  .check-path {
    stroke-dashoffset: 0;
  }
}

/* Transition animations */
.sync-fade-enter-active,
.sync-fade-leave-active {
  transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
}

.sync-fade-enter-from {
  transform: translateY(-4px);
  opacity: 0;
}

.sync-fade-leave-to {
  transform: translateY(4px);
  opacity: 0;
}
</style>
