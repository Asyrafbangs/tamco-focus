import type { MetadataRoute } from 'next';

/**
 * v332 — what a phone needs to install TAMCO Focus to its home screen.
 *
 * It opens on My Day, full screen, in the brand blue. Nothing here makes the
 * application work offline: the service worker (`public/sw.js`) only shows a
 * "you are offline" page, because a safety application must never show
 * yesterday's tasks or findings as if they were today's.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/today',
    name: 'TAMCO Focus',
    short_name: 'TAMCO Focus',
    description: 'What needs attention today, and what to do next.',
    start_url: '/today',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#ffffff',
    theme_color: '#1668e8',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
