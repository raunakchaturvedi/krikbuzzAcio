// Network first, so fans never get a stale app; the cache is for offline use.
const CACHE = 'krikbuzz-v1';
const SHELL = ['/', '/app.js', '/styles.css', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const { pathname, origin } = new URL(e.request.url);
  const isScorecard = pathname === '/api/matches/demo' && !e.request.headers.has('authorization');
  if (e.request.method !== 'GET' || origin !== location.origin || (!SHELL.includes(pathname) && !isScorecard)) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(pathname, copy)); }
        return res;
      })
      .catch(() => caches.match(pathname).then((hit) => hit ?? Response.error())),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((list) => (list[0] ? list[0].focus() : self.clients.openWindow('/'))));
});
