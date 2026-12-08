import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), 'src', path), 'utf8');
const css = read('assets/main.css');

/** The six-digit hex tokens of a theme; a token set to var(--other) takes the value of --other. */
function tokens(selector: string): Map<string, string> {
  const block = css.split(`\n${selector} {`)[1]?.split('\n}')[0];
  if (!block) throw new Error(`Theme block ${selector} not found in main.css`);
  const theme = new Map(
    [...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1]!, m[2]!])
  );
  for (const [, name, target] of block.matchAll(/(--[\w-]+):\s*var\((--[\w-]+)\);/g)) {
    const hex = theme.get(target!);
    if (hex) theme.set(name!, hex);
  }
  return theme;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(theme: Map<string, string>, foreground: string, background: string): number {
  const [low, high] = [foreground, background]
    .map((name) => {
      const hex = theme.get(name);
      if (!hex) throw new Error(`Token ${name} is missing or is not a six-digit hex colour`);
      return luminance(hex);
    })
    .sort((a, b) => a - b);
  return (high! + 0.05) / (low! + 0.05);
}

describe.each([
  ['light', "[data-theme='light'],\n:root"],
  ['dark', "[data-theme='dark']"],
])('%s theme accent contrast', (_name, selector) => {
  const theme = tokens(selector);

  it.each(['--color-accent-solid', '--color-accent-solid-hover', '--color-accent-solid-active'])(
    '--color-on-accent on %s is 4.5:1 or more',
    (background) => {
      expect(contrast(theme, '--color-on-accent', background)).toBeGreaterThanOrEqual(4.5);
    }
  );

  it.each(['--color-background', '--color-surface'])(
    '--color-accent-text on %s is 4.5:1 or more',
    (background) => {
      expect(contrast(theme, '--color-accent-text', background)).toBeGreaterThanOrEqual(4.5);
    }
  );

  // WCAG 1.4.11: focus indicators and input borders need 3:1 against what is next to them
  const surfaces = [
    '--color-background',
    '--color-surface',
    '--color-surface-elevated',
    '--color-surface-raised',
    '--color-surface-sunken',
  ];

  it.each(surfaces)('--color-focus-ring on %s is 3:1 or more', (background) => {
    expect(contrast(theme, '--color-focus-ring', background)).toBeGreaterThanOrEqual(3);
  });

  it.each(surfaces)('--input-border on %s is 3:1 or more', (background) => {
    expect(contrast(theme, '--input-border', background)).toBeGreaterThanOrEqual(3);
  });
});

describe('sign-in brand panel', () => {
  const layout = read('components/AuthLayout.vue');

  function rule(source: string, selector: string): string {
    const body = source.split(`\n${selector} {`)[1]?.split('}')[0];
    if (!body) throw new Error(`Rule ${selector} not found`);
    return body;
  }

  // The ratios of these three tokens against --color-on-accent are tested above
  const tested = [
    '--color-accent-solid',
    '--color-accent-solid-hover',
    '--color-accent-solid-active',
  ];

  it('paints every gradient stop and the icon tile with a tested token', () => {
    const panel = rule(layout, '.auth-layout__brand-panel');
    expect([...panel.matchAll(/var\((--[\w-]+)\)\s+\d+%/g)].map((m) => m[1])).toEqual(tested);
    expect(panel).not.toMatch(/#[0-9a-f]{3,8}|rgba?\(/i);
    expect(rule(layout, '.auth-layout__feature-icon')).toContain(
      'background: var(--color-accent-solid-active);'
    );
  });

  it.each(['tagline', 'feature-icon', 'feature-title', 'feature-desc', 'brand-footer'])(
    '.auth-layout__%s uses opaque --color-on-accent',
    (name) => {
      expect(rule(layout, `.auth-layout__${name}`)).toMatch(/\scolor: var\(--color-on-accent\);/);
    }
  );

  it('gives the inverse brand --color-on-accent', () => {
    expect(read('components/AuthBrand.vue')).toMatch(
      /\.auth-brand--inverse \.auth-brand__name \{\s*color: var\(--color-on-accent\);/
    );
  });
});
