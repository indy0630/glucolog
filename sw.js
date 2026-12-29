const CACHE_NAME = 'glucolog-v17';
const ASSETS = [
  './',
  './index.html',
  './css/style.css?v=17',
  './js/storage.js?v=17',
  './js/hba1c.js?v=17',
  './js/xlsx-parser.js?v=17',
  './js/xlsx-exporter.js?v=17',
  './js/charts.js?v=17',
  './js/app.js?v=17',
  './manifest.json',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  // Network-first (bypass stale HTTP cache) with offline cache fallback
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetTiming = (event.notification.data && event.notification.data.targetTiming) || '';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          if (targetTiming) {
            client.postMessage({ type: 'REMINDER_CLICK', targetTiming });
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        const url = targetTiming ? `./index.html?timing=${encodeURIComponent(targetTiming)}` : './index.html';
        return self.clients.openWindow(url);
      }
      return undefined;
    })
  );
});
