import { ref } from 'vue';

/**
 * Bound to the :key of the app layout's RouterView: increment it to remount the
 * current view. A view that unmounts with a changed value is being remounted,
 * not left.
 */
export const viewEpoch = ref(0);
