<script setup lang="ts">
/** The notice of a page that waits for a choice: what to do, one button, and a way to close it. */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import NoticeCard from './NoticeCard.vue';

const props = defineProps<{
  showBanner: boolean;
  canOpen: boolean;
  loading: boolean;
  message: string | null;
}>();

const emit = defineEmits<{ open: [event: Event]; dismiss: [] }>();

const { t } = useI18n();

const openLabel = computed(() =>
  props.loading ? t('compare.loading') : t('compare.bannerAction')
);
const visible = computed(() => props.showBanner || !!props.message);
</script>

<template>
  <NoticeCard v-if="visible">
    <p v-if="showBanner">{{ t('compare.bannerText') }}</p>
    <p v-if="message" data-test="notice-message">{{ message }}</p>
    <template v-if="showBanner" #actions>
      <button
        v-if="canOpen"
        type="button"
        class="notice-button"
        data-test="open-compare"
        :disabled="loading"
        @click="emit('open', $event)"
      >
        {{ openLabel }}
      </button>
      <button type="button" class="notice-button" data-test="dismiss" @click="emit('dismiss')">
        {{ t('compare.bannerDismiss') }}
      </button>
    </template>
  </NoticeCard>
</template>
