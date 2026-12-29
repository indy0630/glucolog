const CACHE_NAME = 'glucolog-v18';
const ASSETS = [
  './',
  './index.html',
  './css/style.css?v=18',
  './js/storage.js?v=18',
  './js/hba1c.js?v=18',
  './js/xlsx-parser.js?v=18',
  './js/xlsx-exporter.js?v=18',
  './js/charts.js?v=18',
  './js/app.js?v=18',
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

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch (_e) {
      payload = { message: event.data.text() };
    }
  }
  const title = payload.title || '血糖測定の時間です';
  const options = {
    body: payload.message || '食後の血糖値を記録しましょう',
    icon: 'assets/icon-192.png',
    badge: 'assets/icon-192.png',
    tag: payload.tag || 'glucolog-postmeal',
    renotify: true,
    requireInteraction: true,
    vibrate: [300, 100, 300, 100, 300],
    data: { targetTiming: payload.targetTiming || '' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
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
