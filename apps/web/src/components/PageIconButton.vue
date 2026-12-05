<script setup lang="ts">
import { ref } from 'vue';
import EmojiPicker from '@/components/EmojiPicker.vue';

defineProps<{
  icon: string | null | undefined;
  /** Show the icon with no control to change it. */
  readOnly?: boolean;
}>();

const emit = defineEmits<{ select: [icon: string | null] }>();

const open = ref(false);

function select(icon: string | null) {
  open.value = false;
  emit('select', icon);
}
</script>

<template>
  <div class="icon-wrapper">
    <span v-if="readOnly" class="page-icon-static page-icon">{{ icon ?? '📄' }}</span>
    <template v-else>
      <button class="page-icon-btn" title="Change icon" @click="open = !open">
        <span class="page-icon">{{ icon ?? '📄' }}</span>
      </button>
      <div v-if="open" class="emoji-picker-wrapper">
        <EmojiPicker :model-value="icon" @update:model-value="select" @close="open = false" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.icon-wrapper {
  position: relative;
}

.page-icon-static {
  display: block;
  padding: var(--space-2);
}

.page-icon-btn {
  flex-shrink: 0;
  padding: var(--space-2);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-lg);
  transition: all var(--transition-fast);
}

.page-icon-btn:hover {
  background: var(--color-hover);
}

.page-icon {
  font-size: 3rem;
  line-height: 1;
}

.emoji-picker-wrapper {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 100;
  margin-top: var(--space-2);
}

@media (max-width: 767px) {
  .page-icon {
    font-size: var(--text-3xl);
  }
}
</style>
