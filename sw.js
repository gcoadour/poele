// Met en cache l'interface pour un démarrage instantané et le fonctionnement hors ligne.
// Les appels au cloud Nobis (autre origine) ne sont jamais interceptés ni mis en cache.
const CACHE = 'poele-v6';
const SHELL = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'js/app.js', 'js/agua.js', 'js/formula.js', 'js/stove.js', 'js/demo.js', 'js/schedule.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'icons/icon-maskable-192.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
];
// Au-delà, on sert la version en cache plutôt que de laisser l'écran blanc sur un réseau lent.
const NETWORK_TIMEOUT = 3000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Réseau d'abord (pour avoir toujours la dernière version), cache en secours.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const isPage = req.mode === 'navigate';

  const network = fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(isPage ? 'index.html' : req, copy));
    }
    return res;
  });
  // Une page (avec ou sans #ancre, ?paramètres) retombe toujours sur index.html.
  const cached = () => (isPage
    ? caches.match('index.html')
    : caches.match(req, { ignoreSearch: true }));

  e.respondWith(new Promise((resolve) => {
    let done = false;
    const fallback = () => cached().then((r) => {
      if (r && !done) { done = true; resolve(r); }
      return r;
    });
    const timer = setTimeout(fallback, NETWORK_TIMEOUT);
    network
      .then((res) => { clearTimeout(timer); if (!done) { done = true; resolve(res); } })
      .catch(() => {
        clearTimeout(timer);
        fallback().then((r) => { if (!done) { done = true; resolve(r || Response.error()); } });
      });
  }));
  // La mise à jour du cache continue même si la réponse en cache a été servie.
  e.waitUntil(network.catch(() => {}));
});
