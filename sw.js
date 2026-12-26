// bibo.run — Lean Fast-Startup Service Worker
// Precaches only the core map & peak finder files and caches MapLibre / Supabase
// CDN modules on first load for instant repeat startups.

const CACHE_VERSION = 'bibo-run-v2.0.135';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const STATIC_CACHE = `${CACHE_VERSION}-static`;

const PRECACHE_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/app.css',
  './js/app.js',
  './js/social.js',
  './js/summits.js',
  './js/ambient-walkers.js',
  './js/geo-wasm.js',
  './js/geo-cache.js',
  './js/geo-worker.js',
  './js/peak-finder.js',
  './js/astar-router.js',
  './wasm/bibo_geo.wasm',
  './assets/art/bibo-app-icon.jpg',
];

// Never cache live realtime multiplayer, GPS routing, geocoding, or Turnstile checks
const BYPASS_HOSTS = [
  'supabase.co',
  'challenges.cloudflare.com',
  'valhalla1.openstreetmap.de',
  'routing.openstreetmap.de',
  'router.project-osrm.org',
  'nominatim.openstreetmap.org',
  'tiles.openfreemap.org',
  's3.amazonaws.com',
  'googletagmanager.com',
  'google-analytics.com',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_SHELL.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
          )
        )
      )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('bibo-run-') && k !== SHELL_CACHE && k !== STATIC_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function shouldBypass(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  return BYPASS_HOSTS.some((host) => url.hostname.endsWith(host));
}

function isStaticAsset(url) {
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'unpkg.com' || url.hostname === 'esm.sh') return true;
  return (
    url.origin === self.location.origin &&
    /\.(wasm|jpg|jpeg|png|webp|svg|woff2?)(\?.*)?$/i.test(url.pathname)
  );
}

async function matchIgnoringSearch(cache, request) {
  const exact = await cache.match(request);
  if (exact) return exact;
  return (
    (await cache.match(request, { ignoreSearch: true })) ||
    caches.match(request, { ignoreSearch: true })
  );
}

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await matchIgnoringSearch(cache, request);

  if (cached && typeof navigator !== 'undefined' && navigator.onLine === false) {
    return cached;
  }

  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId =
      controller && cached ? setTimeout(() => controller.abort(), 1800) : null;
    const fresh = await fetch(
      request,
      controller ? { cache: 'no-cache', signal: controller.signal } : { cache: 'no-cache' }
    );
    if (timeoutId) clearTimeout(timeoutId);
    if (fresh && fresh.ok && fresh.type !== 'opaque') {
      cache.put(request, fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch {
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shellFallback = await cache.match('./index.html', { ignoreSearch: true });
      if (shellFallback) return shellFallback;
    }
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await matchIgnoringSearch(cache, request);

  const networkPromise = fetch(request)
    .then((fresh) => {
      if (fresh && (fresh.ok || fresh.type === 'opaque')) {
        cache.put(request, fresh.clone()).catch(() => {});
      }
      return fresh;
    })
    .catch(() => null);

  if (cached) return cached;
  const fresh = await networkPromise;
  return fresh || new Response('Offline', { status: 503, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (shouldBypass(url)) return;

  if (isStaticAsset(url)) {
    event.respondWith(staleWhileRevalidate(req, STATIC_CACHE));
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(req, SHELL_CACHE));
  }
});
