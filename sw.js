/* GhostSignal service worker — cache-first app shell for full offline use.
   API calls (/api/...) are never cached: the incident feed must stay live,
   and queued uploads are handled by the store-and-forward logic in app.js. */
'use strict';

const CACHE = 'ghostsignal-v2-chromapulse';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'optical.js',
  'manifest.json',
  'icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.includes('/api/')) return; // network only

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(event.request)
        .then((response) => {
          if (response.ok && url.origin === self.location.origin) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached); // offline: fall back to the cached shell
      return cached || network; // cache-first, refresh in background
    })
  );
});
