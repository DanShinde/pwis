// PWIS service worker: keeps the app shell available offline so queued
// messages can be written without a connection. /api/* is never cached.
const CACHE = 'pwis-shell-2026-12-11.6';
const SHELL = [
  '/', '/css/app.css', '/js/app.js', '/js/api.js', '/js/chat.js', '/js/markdown.js',
  '/js/sse.js', '/js/status.js', '/js/store.js', '/js/voice.js', '/js/voicequeue.js', '/js/today.js', '/js/lens.js', '/js/picker.js', '/js/live.js', '/js/tasks.js', '/js/insights.js', '/icons/icon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') ||
      url.pathname === '/login' || url.pathname === '/setup') return;
  const key = req.mode === 'navigate' ? '/' : url.pathname;
  // Network first, so a deploy shows up at once; the cache is the offline fallback.
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok && res.type === 'basic' && !res.redirected) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(key, copy));
      }
      return res;
    }).catch(() => caches.match(key).then((hit) => hit || Response.error()))
  );
});
