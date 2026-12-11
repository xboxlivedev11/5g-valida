// Keeps the collector's own files cached so it can be reopened inside a dead zone.
// Only same-origin page files are cached; measurements and uploads always go to the network.
const CACHE = 'valida-v7';
const SHELL = ['./', 'index.html', 'config.js', 'js/collector.js', 'js/stability.js', 'js/tschart.js', 'js/ticker.js', 'css/collector.css', 'manifest.json'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.includes('/api/')) return;
  // network first (updates arrive immediately), cache as fallback when offline
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
