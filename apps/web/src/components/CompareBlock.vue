<script lang="ts">
import { defineComponent, h, type PropType, type VNode } from 'vue';
import { useI18n } from 'vue-i18n';
import { blockText, type TextPart } from '@/services/compare-blocks';

interface JsonNode {
  type?: string;
  text?: string;
  attrs?: { level?: unknown; src?: unknown; alt?: unknown };
  content?: JsonNode[];
  marks?: { type?: string }[];
}

/** Own-key lookups only: a node or mark type comes from the page, so "constructor" must not resolve. */
const NODE_TAGS: Readonly<Record<string, string>> = {
  paragraph: 'p',
  heading: 'p',
  bulletList: 'ul',
  orderedList: 'ol',
  taskList: 'ul',
  listItem: 'li',
  taskItem: 'li',
  blockquote: 'blockquote',
  codeBlock: 'pre',
  horizontalRule: 'hr',
  hardBreak: 'br',
};
const MARK_TAGS: Readonly<Record<string, string>> = {
  bold: 'strong',
  italic: 'em',
  code: 'code',
  strike: 's',
  underline: 'u',
};
const KIND_KEYS: Readonly<Record<string, string>> = {
  image: 'compare.blockImage',
  table: 'compare.blockTable',
};

const tagOf = (table: Readonly<Record<string, string>>, name: string | undefined) =>
  name !== undefined && Object.hasOwn(table, name) ? table[name] : undefined;

/**
 * One block of a page, shown read-only. It is built from the block's own data, element
 * by element, and never from an HTML string, so that nothing in a page can run here.
 * Parts that the screen cannot draw (an image, a table) are named, with their text.
 */
export default defineComponent({
  name: 'CompareBlock',
  props: {
    block: { type: String, required: true },
    /** The block as words, with the words only this copy has marked; replaces the text of the block. */
    parts: { type: Array as PropType<TextPart[] | null>, default: null },
  },
  setup(props) {
    const { t } = useI18n();

    const textVNodes = (node: JsonNode): VNode | string => {
      let inner: VNode | string = node.text ?? '';
      for (const mark of node.marks ?? []) {
        const tag = tagOf(MARK_TAGS, mark.type);
        if (tag) inner = h(tag, [inner]);
      }
      return inner;
    };

    const render = (node: JsonNode): VNode | string => {
      if (node.type === 'text') return textVNodes(node);
      const tag = tagOf(NODE_TAGS, node.type);
      if (!tag) {
        const key = (
          node.type !== undefined && Object.hasOwn(KIND_KEYS, node.type)
            ? KIND_KEYS[node.type]
            : 'compare.blockOther'
        ) as string;
        const text = blockText(JSON.stringify(node));
        return h('div', { class: 'block-other' }, [
          h('strong', t(key)),
          text ? h('span', ` ${text}`) : '',
        ]);
      }
      if (tag === 'hr' || tag === 'br') return h(tag);
      const children = (node.content ?? []).map(render);
      const isHeading = node.type === 'heading';
      // A heading is shown as bold text, so that it adds no heading to the screen's outline
      return h(tag, { class: isHeading ? 'block-heading' : undefined }, children);
    };

    return () => {
      let node: JsonNode;
      try {
        node = JSON.parse(props.block) as JsonNode;
      } catch {
        return h('p', { class: 'block-other' }, t('compare.blockOther'));
      }
      if (props.parts) {
        const tag = tagOf(NODE_TAGS, node.type) ?? 'p';
        const parts = props.parts.map((part) =>
          part.only
            ? h('mark', [
                h('span', { class: 'visually-hidden' }, t('compare.onlyThisCopy')),
                part.text,
              ])
            : part.text
        );
        return h(
          tag === 'ul' || tag === 'ol' ? 'p' : tag,
          { class: node.type === 'heading' ? 'block-heading' : undefined },
          parts
        );
      }
      const shown = render(node);
      if (typeof shown !== 'string' && shown.type === 'p' && (node.content ?? []).length === 0) {
        return h('p', { class: 'block-empty' }, t('compare.emptyLine'));
      }
      return typeof shown === 'string' ? h('p', shown) : shown;
    };
  },
});
</script>

<style scoped>
.block-heading {
  font-weight: 700;
}

.block-other {
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
}

.block-empty {
  color: var(--color-text-secondary);
}

:deep(pre) {
  overflow-x: auto;
  font-family: var(--font-family-mono);
  white-space: pre-wrap;
}

:deep(mark) {
  color: var(--color-text-primary);
  background: var(--color-warning-subtle);
  text-decoration: underline;
  text-decoration-style: dotted;
  text-underline-offset: 0.2em;
}

.visually-hidden,
:deep(.visually-hidden) {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
</style>
