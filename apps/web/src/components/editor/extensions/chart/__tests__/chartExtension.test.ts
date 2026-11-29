import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from 'tiptap-markdown';
import { ChartExtension, DEFAULT_CHART_ATTRS } from '../../ChartExtension';
import { buildChartOption } from '../chartRenderer';
import type { ChartTheme } from '../chartRenderer';
import { formatGroupLabel, formatDay } from '../chartLabels';
import { chartFileStem } from '../chartExport';

const CONFIG = {
  databaseId: 'db1',
  viewId: 'v1',
  chartType: 'pie',
  groupByPropertyId: 'status',
  aggregation: 'sum',
  valuePropertyId: 'points',
  datePropertyId: null,
};

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function makeEditor(content: string | Record<string, unknown> = '') {
  editor = new Editor({
    extensions: [
      StarterKit,
      Markdown.configure({ html: true, tightLists: true, bulletListMarker: '-' }),
      ChartExtension,
    ],
    content,
  });
  return editor;
}

function chartAttrs(e: Editor) {
  let found: Record<string, unknown> | null = null;
  e.state.doc.descendants((node) => {
    if (node.type.name === 'chartBlock') found = { ...node.attrs };
  });
  return found;
}

describe('ChartExtension', () => {
  it('inserts a chart with the default, empty config', () => {
    const e = makeEditor('<p>x</p>');
    (e.commands as unknown as { insertChartBlock: () => boolean }).insertChartBlock();
    expect(chartAttrs(e)).toEqual(DEFAULT_CHART_ATTRS);
  });

  it('stores only ids and settings in HTML, and parses them back', () => {
    const e = makeEditor({ type: 'doc', content: [{ type: 'chartBlock', attrs: CONFIG }] });
    const html = e.getHTML();
    expect(html).toContain('data-type="chartBlock"');
    expect(html).toContain('data-database-id="db1"');
    expect(html).not.toContain('data-date-property');

    const copy = makeEditor(html);
    expect(chartAttrs(copy)).toEqual(CONFIG);
  });

  it('round-trips through Markdown as HTML', () => {
    const e = makeEditor({ type: 'doc', content: [{ type: 'chartBlock', attrs: CONFIG }] });
    const storage = e.storage as unknown as { markdown: { getMarkdown: () => string } };
    const md = storage.markdown.getMarkdown();
    expect(md).toContain('data-type="chartBlock"');

    const copy = makeEditor(md);
    expect(chartAttrs(copy)).toEqual(CONFIG);
  });
});

describe('buildChartOption', () => {
  const theme: ChartTheme = {
    series: ['#111111', '#222222', '#333333'],
    text: '#000000',
    textSecondary: '#555555',
    border: '#DDDDDD',
    surface: '#FFFFFF',
    fontFamily: 'Inter',
  };
  const data = { labels: ['A', 'B'], values: [1, 2], seriesName: 'Count' };

  it('gives a pie one palette slot per slice, in fixed order', () => {
    const option = buildChartOption('pie', data, theme) as Record<string, unknown>;
    expect(option.color).toEqual(theme.series);
    const series = (option.series as Array<Record<string, unknown>>)[0]!;
    expect(series.data).toEqual([
      { name: 'A', value: 1 },
      { name: 'B', value: 2 },
    ]);
  });

  it('draws single-series bars in the first slot and keeps ARIA on', () => {
    const option = buildChartOption('bar', data, theme) as Record<string, unknown>;
    expect(option.color).toEqual(['#111111']);
    expect(option.aria).toEqual({ enabled: true });
  });

  it('draws a doughnut with a hole, an area with a fill, and a burndown as steps', () => {
    const doughnut = buildChartOption('doughnut', data, theme) as {
      series: Array<{ radius: unknown }>;
    };
    expect(doughnut.series[0]!.radius).toEqual(['45%', '70%']);
    const area = buildChartOption('area', data, theme) as { series: Array<{ areaStyle: unknown }> };
    expect(area.series[0]!.areaStyle).toBeDefined();
    const burndown = buildChartOption('burndown', data, theme) as {
      series: Array<{ step: unknown }>;
    };
    expect(burndown.series[0]!.step).toBe('end');
  });

  it('refuses a theme with no series colour', () => {
    expect(() => buildChartOption('bar', data, { ...theme, series: [] })).toThrow(/series colour/);
  });
});

describe('chart labels and file names', () => {
  const t = (key: string) => `t:${key}`;
  const ctx = {
    t,
    locale: 'en-GB',
    personName: (id: string) => (id === 'u1' ? 'Asha Kaur' : null),
  };

  it('translates special groups and resolves people and dates', () => {
    expect(formatGroupLabel({ kind: 'empty' }, null, ctx)).toBe('t:chartBlock.groupEmpty');
    expect(formatGroupLabel({ kind: 'other' }, null, ctx)).toBe('t:chartBlock.groupOther');
    const person = {
      id: 'p',
      databaseId: 'd',
      name: 'Owner',
      type: 'PERSON' as const,
      position: 0,
      config: null,
    };
    expect(formatGroupLabel({ kind: 'value', value: 'u1' }, person, ctx)).toBe('Asha Kaur');
    expect(formatGroupLabel({ kind: 'value', value: 'u9' }, person, ctx)).toBe('u9');
    expect(formatDay('2026-11-29', 'en-GB')).toBe('29 Nov 2026');
  });

  it('makes safe file names', () => {
    expect(chartFileStem('Sprint / Q4: tasks')).toBe('Sprint-Q4-tasks');
    expect(chartFileStem('../../etc')).toBe('etc');
    expect(chartFileStem('///')).toBe('chart');
  });
});

describe('lazy loading', () => {
  it('imports ECharts only in chartRenderer.ts, and chartRenderer only with import()', () => {
    // Vitest runs from apps/web.
    const src = join(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__tests__') walk(path);
        } else if (/\.(ts|vue)$/.test(name)) {
          files.push(path);
        }
      }
    };
    walk(src);
    expect(files.length).toBeGreaterThan(50);

    for (const file of files) {
      const rel = relative(src, file);
      const code = readFileSync(file, 'utf8');
      if (!rel.endsWith('chartRenderer.ts')) {
        expect(code, rel).not.toMatch(/from\s+['"]echarts/);
      }
      // Type-only imports are erased; any value import of chartRenderer must be dynamic.
      expect(code, rel).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+['"][./]*chartRenderer['"]/m);
    }
  });
});
