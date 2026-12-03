/*
 * v332 — TAMCO Focus service worker.
 *
 * One job: when a page cannot be reached because the phone has no
 * connection, show /offline.html instead of the browser's error page.
 *
 * It deliberately caches nothing else. No page, no data, no API response:
 * a safety application must never show yesterday's tasks or findings as if
 * they were today's, and a cached page could also outlive a sign-out.
 * Everything else goes to the network exactly as it would without this file.
 */

const CACHE = 'tamco-focus-offline-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload' })))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  // Only full page loads. Server Actions, data and files are left alone, so
  // a failed save still reports its own error in the page that made it.
  if (event.request.mode !== 'navigate') return;

  event.respondWith(
    fetch(event.request).catch(async () => {
      const cached = await caches.match(OFFLINE_URL);
      return cached ?? Response.error();
    }),
  );
});
