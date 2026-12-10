<script setup lang="ts">
/** What the version history shows in place of its list: loading, an error, or no entries. */
defineProps<{
  state: 'loading' | 'error' | 'empty';
  /** The message of the error state. */
  error: string | null;
}>();

const emit = defineEmits<{ retry: [] }>();
</script>

<template>
  <!-- Loading Skeleton -->
  <div v-if="state === 'loading'" class="modal-loading">
    <div class="skeleton-list">
      <div v-for="i in 4" :key="i" class="skeleton-item">
        <div class="skeleton-badge"></div>
        <div class="skeleton-content">
          <div class="skeleton-title"></div>
          <div class="skeleton-meta"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Error State -->
  <div v-else-if="state === 'error'" class="modal-error">
    <div class="error-icon">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.5" />
        <path d="M12 8V12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        <circle cx="12" cy="16" r="1" fill="currentColor" />
      </svg>
    </div>
    <p>{{ error }}</p>
    <button class="retry-btn" @click="emit('retry')">{{ $t('common.tryAgain') }}</button>
  </div>

  <!-- Empty State -->
  <div v-else class="modal-empty">
    <div class="empty-icon">
      <svg width="48" height="48" viewBox="0 0 48 48" fill="none">
        <circle
          cx="24"
          cy="24"
          r="18"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-dasharray="4 4"
        />
        <path
          d="M24 14V24L30 28"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </div>
    <h3>{{ $t('versionHistory.noVersions') }}</h3>
    <p>{{ $t('versionHistory.noVersionsDescription') }}</p>
  </div>
</template>

<style scoped>
/* Loading Skeleton */
.modal-loading {
  padding: var(--space-5) var(--space-6);
}

.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.skeleton-item {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  padding: var(--space-3) var(--space-4);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
}

.skeleton-badge {
  width: 56px;
  height: 24px;
  background: var(--color-border-subtle);
  border-radius: var(--radius-sm);
  animation: skeleton-pulse 1.8s ease-in-out infinite;
}

.skeleton-content {
  flex: 1;
}

.skeleton-title {
  width: 60%;
  height: 14px;
  margin-bottom: var(--space-2);
  background: var(--color-border-subtle);
  border-radius: var(--radius-sm);
  animation: skeleton-pulse 1.8s ease-in-out infinite;
  animation-delay: 0.15s;
}

.skeleton-meta {
  width: 40%;
  height: 10px;
  background: var(--color-border-subtle);
  border-radius: var(--radius-sm);
  animation: skeleton-pulse 1.8s ease-in-out infinite;
  animation-delay: 0.3s;
}

@keyframes skeleton-pulse {
  0%,
  100% {
    opacity: 0.4;
  }
  50% {
    opacity: 0.8;
  }
}

/* Error State — grounded, clear, actionable */
.modal-error {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  align-items: center;
  padding: var(--space-12) var(--space-8);
  text-align: center;
}

.error-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  color: var(--color-error);
  background: var(--color-error-subtle);
  border-radius: var(--radius-full);
}

.modal-error p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-secondary);
}

.retry-btn {
  padding: var(--space-2) var(--space-5);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-accent-text);
  cursor: pointer;
  background: var(--color-accent-subtle);
  border: 1px solid var(--color-accent-muted);
  border-radius: var(--radius-md);
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast);
}

.retry-btn:hover {
  background: var(--color-accent-muted);
  border-color: var(--color-accent);
}

.retry-btn:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

/* Empty State */
.modal-empty {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  align-items: center;
  padding: var(--space-12) var(--space-8);
  text-align: center;
}

.empty-icon {
  margin-bottom: var(--space-2);
  color: var(--color-text-tertiary);
  opacity: 0.4;
}

.modal-empty h3 {
  margin: 0;
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--color-text-primary);
}

.modal-empty p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-secondary);
}
</style>
