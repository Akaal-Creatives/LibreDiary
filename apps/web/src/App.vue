<script setup lang="ts">
import { RouterView } from 'vue-router';
import ToastContainer from '@/components/ui/ToastContainer.vue';
import SessionCheckNotice from '@/components/SessionCheckNotice.vue';
import { useAuthStore } from '@/stores/auth';

const authStore = useAuthStore();
</script>

<template>
  <RouterView />
  <SessionCheckNotice v-if="authStore.waitingForSession" />
  <ToastContainer />
</template>

<style>
html,
body,
#app {
  height: 100%;
  margin: 0;
  padding: 0;
}
</style>
