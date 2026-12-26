// Service worker : app shell hors-ligne + cache des images et réponses API.
const VERSION = 'v38';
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
  if (url.origin === self.location.origin) {
    // API du serveur auto-hébergé : jamais en cache (données de compte, réponses personnelles).
    if (/^\/(api\/|auth\/|me(\/|$)|sync$|identify$|admin\/|billing\/|config$|healthz$)/.test(url.pathname)) return;
    // Photos des cartes rangées sur le serveur : noms uniques, jamais modifiées → cache d'abord.
    if (url.pathname.startsWith('/photos/')) {
      e.respondWith(cacheFirst(req));
      return;
    }
    // App shell : réseau d'abord pour avoir les mises à jour, cache hors-ligne.
    e.respondWith(networkFirst(req, SHELL));
  }
});

async function cacheFirst(req) {
  const cache = await caches.open(RUNTIME);
  const hit = await cache.match(req);
  // Une réponse « opaque » peut être une erreur (image pas encore en ligne) : on ne s'y fie pas.
  if (hit && hit.type !== 'opaque') return hit;
  // Requête CORS (les deux sites l'acceptent) : on connaît le statut et on ne garde que les réussites.
  const res = await fetch(req.url, { mode: 'cors', credentials: 'omit' }).catch(() => fetch(req));
  if (res.ok && res.type !== 'opaque') cache.put(req, res.clone());
  else if (hit) return hit;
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
    if (req.cache === 'reload') throw err; // actualisation demandée : pas de vieille copie
    const hit = await cache.match(req, { ignoreSearch: cacheName === SHELL });
    if (hit) return hit;
    if (req.mode === 'navigate') return cache.match('index.html');
    throw err;
  }
}
