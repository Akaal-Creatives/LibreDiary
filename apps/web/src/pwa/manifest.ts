import type { ManifestOptions } from 'vite-plugin-pwa';

const APP_ICON = { src: '/android-chrome-192x192.png', sizes: '192x192', type: 'image/png' };

/**
 * The web app manifest. vite-plugin-pwa writes it to manifest.webmanifest and
 * links it from index.html, so the browser offers to install the app.
 * Each icon path is a file in public/ (a test checks this).
 */
export const webManifest: Partial<ManifestOptions> = {
  id: '/',
  name: 'LibreDiary',
  short_name: 'LibreDiary',
  description: 'Open-source knowledge management and note-taking platform',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  theme_color: '#6B8F71',
  background_color: '#F6F8F6',
  icons: [
    APP_ICON,
    { src: '/android-chrome-512x512.png', sizes: '512x512', type: 'image/png' },
    {
      src: '/android-chrome-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
  shortcuts: [
    {
      name: 'Quick Capture',
      short_name: 'Capture',
      description: 'Quickly capture a new note',
      url: '/app/dashboard?action=quick-capture',
      icons: [APP_ICON],
    },
    {
      name: 'New Page',
      short_name: 'New Page',
      description: 'Create a new page',
      url: '/app/dashboard?action=new-page',
      icons: [APP_ICON],
    },
  ],
};
