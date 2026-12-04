// Keeps the collector's own files cached so the page can be reopened inside a dead zone.
// API calls always go to the network (never cached).
const CACHE = 'valida-m-v1';
const SHELL = ['/m/', '/m/app.js', '/m/app.css', '/m/manifest.json'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || !SHELL.includes(u.pathname)) return;
  // network first (pick up updates), cache when offline
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return r; })
    .catch(() => caches.match(e.request)));
});
