<script setup lang="ts">
/** What one version holds, with the choice to bring it back. */
import { computed } from 'vue';
import { CONTENT_FORMAT_ENVELOPE } from '@librediary/shared/utils';
import type { PageVersion } from '@/services';
import type { VersionContent } from '@/services/version-content';
import { usePreviewContent } from '@/composables/usePreviewContent';

const props = defineProps<{
  version: PageVersion;
  /** Null while the version is on its way. */
  content: VersionContent | null;
  failed: boolean;
  access: 'ready' | 'read-only' | 'unavailable';
  restoring: boolean;
  /** A live page: the browser restores the text only, as an edit for every member. */
  live?: boolean;
}>();

const emit = defineEmits<{ back: []; restore: [] }>();

const { text, absent } = usePreviewContent(
  props,
  { failed: 'versionHistory.failedToLoad', locked: 'versionHistory.locked' },
  // Only an editor gets the state of an older version
  () =>
    props.access === 'read-only' && !props.version.hasSavedText
      ? 'versionHistory.editorsOnly'
      : 'versionHistory.unreadable'
);

// Sealed entries have the age of the version, with saved text or not
const mayBeOlder = computed(
  () => !props.version.hasSavedText && props.version.yjsFormat !== CONTENT_FORMAT_ENVELOPE
);

const advice = computed(() => {
  if (props.access === 'unavailable') return 'versionHistory.restoreUnavailable';
  if (props.access !== 'ready' || !text.value?.restorable) return null;
  return props.live ? 'versionHistory.liveReplaceNote' : 'versionHistory.replaceNote';
});

// Shown, and disabled, while the version is on its way
const offersRestore = computed(
  () => props.access === 'ready' && (!props.content || !!text.value?.restorable)
);
</script>

<template>
  <div class="version-preview">
    <h3 ref="heading" class="preview-title" tabindex="-1">
      v{{ version.version }} · {{ version.title }}
    </h3>
    <p v-if="mayBeOlder" class="preview-note">{{ $t('versionHistory.olderNote') }}</p>
    <p v-if="absent" class="preview-note">{{ $t(absent) }}</p>
    <template v-else-if="text">
      <pre
        v-if="text.text"
        class="preview-text"
        tabindex="0"
        :aria-label="$t('versionHistory.previewLabel')"
        >{{ text.text }}</pre>
      <p v-else class="preview-note">{{ $t('versionHistory.previewEmpty') }}</p>
      <p v-if="!text.restorable" class="preview-note">
        {{ $t(text.incomplete ? 'versionHistory.incomplete' : 'versionHistory.cannotRestore') }}
      </p>
    </template>
    <p v-if="advice" class="preview-note">{{ $t(advice) }}</p>
    <div class="preview-actions">
      <button type="button" data-test="back" @click="emit('back')">{{ $t('common.back') }}</button>
      <button
        v-if="offersRestore"
        type="button"
        data-test="restore"
        :disabled="!content"
        :aria-disabled="restoring"
        @click="emit('restore')"
      >
        {{ $t('versionHistory.restoreVersion') }}
      </button>
    </div>
  </div>
</template>

<style scoped src="./version-preview.css"></style>
