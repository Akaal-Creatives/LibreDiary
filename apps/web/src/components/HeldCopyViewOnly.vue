<script setup lang="ts">
/**
 * A member who can only read a page still has a copy of it from this device. The copy is safe.
 * The member can download it, and can delete it after a confirmation. Nothing is deleted without
 * that confirmation.
 */
import { nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import NoticeCard from './NoticeCard.vue';
import type { ViewOnlyCopy } from '@/composables/useHeldCopies';

defineProps<{ copies: ViewOnlyCopy[] }>();

const { t } = useI18n();
const confirming = ref<string | null>(null);
const failed = ref(false);
const confirmButton = ref<HTMLButtonElement[] | HTMLButtonElement | null>(null);

async function ask(id: string) {
  confirming.value = id;
  await nextTick();
  const target = Array.isArray(confirmButton.value) ? confirmButton.value[0] : confirmButton.value;
  target?.focus();
}

async function remove(copy: ViewOnlyCopy) {
  failed.value = false;
  try {
    await copy.remove();
    confirming.value = null;
  } catch (error) {
    console.warn('Failed to delete the copy from this device:', error);
    failed.value = true;
  }
}
</script>

<template>
  <NoticeCard v-for="copy in copies" :key="copy.id" data-test="view-only-copy">
    <p>{{ t('heldCopy.viewOnly') }}</p>
    <p v-if="failed" role="alert">{{ t('heldCopy.deleteFailed') }}</p>
    <p v-if="confirming === copy.id" role="alertdialog" :aria-label="t('heldCopy.confirmTitle')">
      {{ t('heldCopy.confirmText') }}
    </p>
    <template #actions>
      <template v-if="confirming !== copy.id">
        <button
          type="button"
          class="notice-button"
          data-test="download-copy"
          @click="copy.download()"
        >
          {{ t('heldCopy.download') }}
        </button>
        <button type="button" class="notice-button" data-test="delete-copy" @click="ask(copy.id)">
          {{ t('heldCopy.delete') }}
        </button>
      </template>
      <template v-else>
        <button
          ref="confirmButton"
          type="button"
          class="notice-button"
          data-test="confirm-delete"
          @click="remove(copy)"
        >
          {{ t('heldCopy.confirmDelete') }}
        </button>
        <button
          type="button"
          class="notice-button"
          data-test="keep-copy"
          @click="confirming = null"
        >
          {{ t('heldCopy.keep') }}
        </button>
      </template>
    </template>
  </NoticeCard>
</template>
