import { computed, onMounted, useTemplateRef } from 'vue';

/** What a history preview gets for one entry: its text, or why there is none. */
type PreviewContent = { kind: 'locked' } | { kind: 'unreadable' } | { kind: 'text' };

interface PreviewKeys {
  /** The read failed. */
  failed: string;
  /** The workspace key is locked. */
  locked: string;
}

function isText<C extends PreviewContent>(content: C): content is Extract<C, { kind: 'text' }> {
  return content.kind === 'text';
}

/**
 * The shared part of a history preview: the element with `ref="heading"` takes
 * the focus when the preview opens, `text` holds the content when it is there,
 * and `absent` is the locale key that tells why it is not.
 */
export function usePreviewContent<C extends PreviewContent>(
  props: { readonly content: C | null; readonly failed: boolean },
  keys: PreviewKeys,
  /** The locale key for content that is not text and not locked. */
  unreadable: (content: C) => string
) {
  const heading = useTemplateRef<HTMLElement>('heading');
  // The list entry that had the focus is gone
  onMounted(() => heading.value?.focus());

  const text = computed(() => {
    const { content } = props;
    return content && isText(content) ? content : null;
  });

  const absent = computed((): string | null => {
    const { content } = props;
    if (props.failed) return keys.failed;
    if (!content) return 'common.loading';
    if (isText(content)) return null;
    if (content.kind === 'locked') return keys.locked;
    return unreadable(content);
  });

  return { text, absent };
}
