// Service Worker para GASO MX - PWA & Android TWA con soporte Offline robusto
const CACHE_NAME = 'gaso-pwa-v89';
const STATIC_RESOURCES = [
  '/manifest.json',
  '/logo.png',
  '/portada.jpg',
  '/aviso-privacidad.html',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable.png',
  '/screenshot-mobile.png',
  '/screenshot-desktop.png',
  '/cursor-cotizador.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_RESOURCES).catch(err => {
        console.warn('Pre-cache error:', err);
      });
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (
    req.method !== 'GET' ||
    url.pathname.startsWith('/auth') ||
    url.pathname.startsWith('/crm') ||
    url.pathname.startsWith('/gemini') ||
    url.pathname.startsWith('/portal') ||
    url.pathname.startsWith('/portfolio-sso') ||
    url.pathname.startsWith('/cuenta') ||
    url.pathname.startsWith('/shop') ||
    url.pathname.startsWith('/tienda') ||
    url.pathname.startsWith('/lead') ||
    url.pathname.startsWith('/config') ||
    url.pathname.startsWith('/webhook-mp') ||
    url.pathname.startsWith('/vault') ||
    url.pathname.startsWith('/mercadopago') ||
    url.pathname.startsWith('/catalog') ||
    url.pathname.startsWith('/fx') ||
    url.pathname.startsWith('/tecno-catalog') ||
    url.pathname.startsWith('/syscom-sync') ||
    url.pathname.startsWith('/client-auth') ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/functions/')
  ) {
    return;
  }

  const path = url.pathname;
  // NUNCA cache-first para HTML/SW: era la causa de “sigue igual” tras deploy
  const isHtml = req.mode === 'navigate' || path === '/' || path === '/index.html' || path.endsWith('.html');
  const isSw = path === '/sw.js';
  if (isHtml || isSw) {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((networkResponse) => {
          if (isHtml && networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(req, clone);
              if (path === '/' || path === '/index.html') {
                cache.put('/', clone.clone());
                cache.put('/index.html', clone.clone());
              }
            });
          }
          return networkResponse;
        })
        .catch(() => caches.match(req).then(cached => cached || caches.match('/index.html') || caches.match('/')))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cachedResponse) => {
      const fetchPromise = fetch(req)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return networkResponse;
        })
        .catch(() => cachedResponse);
      return cachedResponse || fetchPromise;
    })
  );
});
