<script setup lang="ts">
/** How many members of a workspace have a hybrid key share. */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { KEY_SHARE_VERSION } from '@librediary/shared/utils';
import { encryptionService } from '@/services/encryption.service';

const props = defineProps<{ organizationId: string }>();

const { t } = useI18n();
const versions = ref<number[]>([]);

const total = computed(() => versions.value.length);
const hybrid = computed(
  () => versions.value.filter((version) => version >= KEY_SHARE_VERSION.HYBRID).length
);

watch(
  () => props.organizationId,
  async (orgId) => {
    versions.value = [];
    try {
      const shares = await encryptionService.listWorkspaceKeyShares(orgId);
      if (props.organizationId === orgId) versions.value = shares.map((share) => share.version);
    } catch (error) {
      console.error('Failed to read the key shares:', error);
    }
  },
  { immediate: true }
);
</script>

<template>
  <div v-if="total > 0" class="key-share-count" data-testid="key-share-count">
    <p class="key-share-count__line">{{ t('keyShares.count', { hybrid, total }) }}</p>
    <p v-if="hybrid < total" class="key-share-count__hint">{{ t('keyShares.countHint') }}</p>
  </div>
</template>

<style scoped>
.key-share-count {
  margin-top: var(--space-3);
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
}

.key-share-count__line {
  margin: 0;
  font-weight: 500;
  color: var(--color-text-primary);
}

.key-share-count__hint {
  margin: var(--space-1) 0 0;
  color: var(--color-text-secondary);
}
</style>
