<script setup lang="ts">
import { useDatabasesStore } from '@/stores';

const databasesStore = useDatabasesStore();
</script>

<template>
  <p
    v-if="databasesStore.pendingCount > 0 || databasesStore.fromLocalCopy"
    class="database-offline-status"
    role="status"
  >
    <span v-if="databasesStore.fromLocalCopy">{{ $t('databases.offline.localCopy') }}</span>
    <span v-if="databasesStore.pendingCount > 0">
      {{ $t('databases.offline.pending', databasesStore.pendingCount) }}
    </span>
  </p>
</template>

<style scoped>
.database-offline-status {
  display: flex;
  gap: var(--space-3);
  margin: var(--space-1) 0 0;
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
}
</style>
