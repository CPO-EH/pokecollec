// Service worker : app shell hors-ligne + cache des images et réponses API.
const VERSION = 'v30';
const SHELL = `shell-${VERSION}`;
const RUNTIME = `runtime-${VERSION}`;
const SHELL_FILES = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/api.js', 'js/db.js', 'js/scanner.js', 'js/ui.js', 'js/account.js', 'js/grading.js', 'js/pregrade.js', 'js/pregrade-cam.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== RUNTIME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Images de cartes et scripts CDN : cache d'abord.
  if (url.hostname === 'assets.tcgdex.net' || url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(cacheFirst(req));
    return;
  }
  // API : réseau d'abord, cache en secours (consultation hors-ligne).
  if (url.hostname === 'api.tcgdex.net') {
    e.respondWith(networkFirst(req));
    return;
  }
  // App shell : réseau d'abord pour avoir les mises à jour, cache hors-ligne.
  if (url.origin === self.location.origin) {
    e.respondWith(networkFirst(req, SHELL));
  }
});

async function cacheFirst(req) {
  const cache = await caches.open(RUNTIME);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
  return res;
}

async function networkFirst(req, cacheName = RUNTIME) {
  const cache = await caches.open(cacheName);
  try {
    // Pour l'app shell, on revalide auprès du serveur (pas de version périmée du cache HTTP).
    const res = await fetch(req, cacheName === SHELL ? { cache: 'no-cache' } : undefined);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: cacheName === SHELL });
    if (hit) return hit;
    if (req.mode === 'navigate') return cache.match('index.html');
    throw err;
  }
}
