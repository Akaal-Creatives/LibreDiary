import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { webManifest } from '../manifest';

const webRoot = resolve(__dirname, '../../..');
const publicDir = resolve(webRoot, 'public') + '/';
const viteConfig = readFileSync(resolve(webRoot, 'vite.config.ts'), 'utf-8');

describe('web manifest', () => {
  it('has what a browser needs to offer the install', () => {
    expect(webManifest).toMatchObject({
      name: expect.any(String),
      start_url: '/',
      display: 'standalone',
    });
    const sizes = webManifest.icons!.map((icon) => icon.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
  });

  it('points only to icons that exist in public/', () => {
    const icons = [
      ...webManifest.icons!,
      ...webManifest.shortcuts!.flatMap((shortcut) => shortcut.icons ?? []),
    ];
    for (const icon of icons) {
      expect(existsSync(publicDir + icon.src.replace(/^\//, '')), icon.src).toBe(true);
    }
  });

  it('is the manifest the PWA plugin writes, with no second copy in public/', () => {
    expect(viteConfig).toMatch(/manifest:\s*webManifest/);
    expect(viteConfig).not.toMatch(/manifest:\s*false/);
    expect(existsSync(publicDir + 'manifest.webmanifest')).toBe(false);
  });
});
