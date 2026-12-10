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
type ButtonRef = HTMLButtonElement[] | HTMLButtonElement | null;
const confirmButton = ref<ButtonRef>(null);
const deleteButton = ref<ButtonRef>(null);

/** The rendered button of one copy: the notices are a list, so a ref can be an array. */
function buttonOf(buttons: ButtonRef, copyId: string): HTMLButtonElement | undefined {
  const list = Array.isArray(buttons) ? buttons : buttons ? [buttons] : [];
  return list.find((button) => button.closest('[data-copy]')?.getAttribute('data-copy') === copyId);
}

async function ask(id: string) {
  confirming.value = id;
  await nextTick();
  buttonOf(confirmButton.value, id)?.focus();
}

/** Close the question, and give the focus back to the button that opened it. */
async function keep(id: string) {
  confirming.value = null;
  await nextTick();
  buttonOf(deleteButton.value, id)?.focus();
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
  <NoticeCard v-for="copy in copies" :key="copy.id" :data-copy="copy.id" data-test="view-only-copy">
    <p>{{ t('heldCopy.viewOnly') }}</p>
    <p v-if="failed" role="alert">{{ t('heldCopy.deleteFailed') }}</p>
    <p v-if="confirming === copy.id" :id="`confirm-${copy.id}`" data-test="confirm-text">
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
        <button
          ref="deleteButton"
          type="button"
          class="notice-button"
          data-test="delete-copy"
          @click="ask(copy.id)"
        >
          {{ t('heldCopy.delete') }}
        </button>
      </template>
      <template v-else>
        <button
          ref="confirmButton"
          type="button"
          class="notice-button"
          data-test="confirm-delete"
          :aria-describedby="`confirm-${copy.id}`"
          @click="remove(copy)"
        >
          {{ t('heldCopy.confirmDelete') }}
        </button>
        <button type="button" class="notice-button" data-test="keep-copy" @click="keep(copy.id)">
          {{ t('heldCopy.keep') }}
        </button>
      </template>
    </template>
  </NoticeCard>
</template>
