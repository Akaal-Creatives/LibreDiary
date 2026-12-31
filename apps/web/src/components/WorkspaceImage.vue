<script setup lang="ts">
import { computed, watch } from 'vue';
import { useDecryptedFile } from '@/composables/useDecryptedFile';

/** An image that may be an upload of an encrypted workspace. It draws nothing until it can. */
const props = defineProps<{ src: string; alt: string }>();
const emit = defineEmits<{ error: [] }>();

const { url, status } = useDecryptedFile(computed(() => props.src));

watch(status, (now) => {
  if (now === 'broken' || now === 'unavailable') emit('error');
});
</script>

<template>
  <img v-if="url" :src="url" :alt="alt" @error="emit('error')" />
</template>
