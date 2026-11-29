import { describe, it, expect } from 'vitest';
import { mountChart } from '../chartRenderer';

const theme = {
  series: ['#257DE0', '#F47230'],
  text: '#2C2F2C',
  textSecondary: '#5C605C',
  border: '#E0E4E0',
  surface: '#FFFFFF',
  fontFamily: 'sans-serif',
};

describe('mountChart (real ECharts, SVG renderer)', () => {
  it('draws SVG and exports it as an SVG string', () => {
    const el = document.createElement('div');
    Object.defineProperty(el, 'clientWidth', { value: 400 });
    Object.defineProperty(el, 'clientHeight', { value: 300 });
    document.body.appendChild(el);

    const handle = mountChart(
      el,
      'bar',
      { labels: ['To do', 'Done'], values: [3, 5], seriesName: 'Count' },
      theme
    );
    const svg = handle.toSvg();
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('To do');

    handle.update('pie', { labels: ['To do', 'Done'], values: [3, 5], seriesName: 'Count' }, theme);
    expect(handle.toSvg()).toContain('Done');
    handle.dispose();
    el.remove();
  });
});
