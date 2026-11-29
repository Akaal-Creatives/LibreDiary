import { Node, mergeAttributes } from '@tiptap/core';
import type { ChainedCommands } from '@tiptap/core';
import { VueNodeViewRenderer } from '@tiptap/vue-3';
import type { Component } from 'vue';
import { DEFAULT_CHART_BLOCK_CONFIG } from '@librediary/shared';
import type { ChartBlockConfig } from '@librediary/shared';
import ChartNodeView from './chart/ChartNodeView.vue';

/** Default attrs for a new chart block: nothing picked yet. */
export const DEFAULT_CHART_ATTRS: ChartBlockConfig = DEFAULT_CHART_BLOCK_CONFIG;

/** attr name -> HTML data attribute, so HTML and Markdown (html: true) round-trip. */
function dataAttr<K extends keyof ChartBlockConfig>(name: K, html: string) {
  return {
    default: DEFAULT_CHART_ATTRS[name],
    parseHTML: (el: HTMLElement) => el.getAttribute(html) ?? DEFAULT_CHART_ATTRS[name],
    renderHTML: (attrs: Record<string, unknown>) =>
      attrs[name] == null ? {} : { [html]: String(attrs[name]) },
  };
}

/**
 * Chart block: draws a chart from a database view. The node keeps only ids and
 * settings; rows load at view time through the API, so access checks apply.
 */
export const ChartExtension = Node.create({
  name: 'chartBlock',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      databaseId: dataAttr('databaseId', 'data-database-id'),
      viewId: dataAttr('viewId', 'data-view-id'),
      chartType: dataAttr('chartType', 'data-chart-type'),
      groupByPropertyId: dataAttr('groupByPropertyId', 'data-group-by'),
      aggregation: dataAttr('aggregation', 'data-aggregation'),
      valuePropertyId: dataAttr('valuePropertyId', 'data-value-property'),
      datePropertyId: dataAttr('datePropertyId', 'data-date-property'),
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="chartBlock"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'chartBlock' })];
  },

  addNodeView() {
    return VueNodeViewRenderer(ChartNodeView as Component);
  },

  // @ts-expect-error — custom command type not in tiptap's RawCommands interface
  addCommands() {
    return {
      insertChartBlock:
        () =>
        ({ chain }: { chain: () => ChainedCommands }) =>
          chain()
            .insertContent({ type: 'chartBlock', attrs: { ...DEFAULT_CHART_ATTRS } })
            .run(),
    };
  },
});
