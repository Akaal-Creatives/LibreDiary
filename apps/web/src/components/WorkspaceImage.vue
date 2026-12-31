<script setup lang="ts">
import { computed, watch } from 'vue';
import FileStatus from './FileStatus.vue';
import { useDecryptedFile } from '@/composables/useDecryptedFile';

/** An image that may be an encrypted upload. Until it opens, it draws nothing or says why. */
const props = defineProps<{ src: string; alt: string }>();
const emit = defineEmits<{ error: [] }>();

const { url, status } = useDecryptedFile(computed(() => props.src));

watch(status, (now) => {
  if (now === 'broken' || now === 'unavailable') emit('error');
});
</script>

<template>
  <img v-if="url" :src="url" :alt="alt" @error="emit('error')" />
  <FileStatus v-else-if="status === 'locked' || status === 'noKey'" :status="status" />
</template>
