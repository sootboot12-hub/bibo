// bibo.run — Instant-Load Offline-Ready PWA Service Worker
// Precaches complete app shell (HTML, CSS, ALL JS ES modules, core sprites & Three.js)
// so a freshly installed PWA boots cleanly offline, while bypassing live multiplayer & routing APIs.

const CACHE_VERSION = 'bibo-run-v2.0.111';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const MEDIA_CACHE = `${CACHE_VERSION}-media`;

// Complete app shell needed for 100% offline startup on a fresh cache!
const PRECACHE_SHELL = [
  './',
  './index.html',
  './games/',
  './games/arcade.css',
  './games/arcade.js',
  './games/catalog.json',
  './market.html',
  './map.html',
  './stats.html',
  './comics.html',
  './blog.html',
  './art.html',
  './manifest.json',
  './styles.css',
  './js/app.js',
  './js/ar-renderer.js',
  './js/astar-router.js',
  './js/bibo-props-2d.js',
  './js/bibo-sprites.js',
  './js/duo-match.js',
  './js/easter-eggs.js',
  './js/geo.js',
  './js/optical-flow.js',
  './js/peak-finder.js',
  './js/poster-crumple.js',
  './js/push.js',
  './js/pwa.js',
  './js/qr-handshake.js',
  './js/sensors.js',
  './js/sky-creatures.js',
  './js/snapshot.js',
  './js/solana-wallet.js',
  './js/sound.js',
  './js/visual-slam.js',
  './js/klt.wasm',
  './js/frame-profile.js',
  './js/wardrobe.js',
  './js/weapon-throw.js',
  './js/yolo-detector.js',
  './js/yolo-icons.js',
  './js/yolo-worker.js',
];

const PRECACHE_MEDIA = [
  ...['find', 'harbor', 'bamboo', 'kitsune', 'sunrise', 'summit'].map(name => './games/covers/' + name + '.webp'),
  './assets/art/bibo-app-icon.jpg',
  './assets/art/bibo-city-adventure.jpg',
  './assets/art/bibo-wife-portrait.jpg',
  './assets/art/poster-crumple-ball.jpg',
  './assets/art/bibo-sprites.jpg',
  './assets/art/bibo-hit-sprites.jpg',
  './assets/art/bibo-partner-sprites.jpg',
  './assets/art/bibo-sky-pests.jpg',
  './assets/art/bibo-boss-monsters.jpg',
  './assets/art/bibo-weapons.jpg',
  './assets/art/bibo-victory-badge.jpg',
  './assets/art/bibo-duo-meetup.jpg',
  './assets/market/headgear-sheet.jpg',
  './assets/market/pets-sheet.jpg',
  './assets/market/skin-courier-sprites.jpg',
  'https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.js',
];

// Never cache live realtime multiplayer, GPS routing, geocoding, or analytics endpoints
const BYPASS_HOSTS = [
  'supabase.co',
  'challenges.cloudflare.com',
  'routing.openstreetmap.de',
  'router.project-osrm.org',
  'nominatim.openstreetmap.org',
  'googletagmanager.com',
  'google-analytics.com',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then((cache) =>
        Promise.allSettled(
          PRECACHE_SHELL.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
          )
        )
      ),
      caches.open(MEDIA_CACHE).then((cache) =>
        Promise.allSettled(
          PRECACHE_MEDIA.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
          )
        )
      ),
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('bibo-run-') && k !== SHELL_CACHE && k !== MEDIA_CACHE)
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

function isMediaAsset(url) {
  return (
    url.origin === self.location.origin &&
    /\.(jpg|jpeg|png|webp|gif|svg|woff2?)(\?.*)?$/i.test(url.pathname)
  );
}

function isFontOrCdnStatic(url) {
  return (
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com' ||
    url.hostname === 'cdn.jsdelivr.net'
  );
}

async function matchIgnoringSearch(cache, request) {
  const exact = await cache.match(request);
  if (exact) return exact;
  const relaxed = await cache.match(request, { ignoreSearch: true });
  if (relaxed) return relaxed;
  return caches.match(request, { ignoreSearch: true });
}

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await matchIgnoringSearch(cache, request);

  // If browser already knows it's offline, serve cached app shell immediately (0ms!)
  if (cached && typeof navigator !== 'undefined' && navigator.onLine === false) {
    return cached;
  }

  try {
    // Cap network wait at 2.2s when we already have a cached copy so flaky outdoor 1-bar signal never hangs!
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId =
      controller && cached ? setTimeout(() => controller.abort(), 2200) : null;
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

  if (cached) {
    return cached;
  }
  const fresh = await networkPromise;
  if (fresh) return fresh;
  return new Response('Offline', { status: 503, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (shouldBypass(url)) return;

  // 1) Heavy Nano Banana art, sprites, comics, Three.js & fonts -> Stale-While-Revalidate
  if (isMediaAsset(url) || isFontOrCdnStatic(url)) {
    event.respondWith(staleWhileRevalidate(req, MEDIA_CACHE));
    return;
  }

  // 2) Same-origin HTML, JS, CSS, JSON -> Network-First with ignoreSearch offline fallback!
  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(req, SHELL_CACHE));
  }
});

// Web Push notifications (Golden Beacons, daily walks, comics & SOL skin drops)
self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }
  const title = payload.title || 'bibo.run';
  const options = {
    body: payload.body || 'Step outside and follow Bibo!',
    icon: payload.icon || './assets/art/bibo-app-icon.jpg',
    badge: payload.badge || './assets/art/bibo-app-icon.jpg',
    tag: payload.tag || 'bibo-alert',
    vibrate: [80, 40, 80],
    data: { url: payload.url || './index.html' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data && event.notification.data.url) || './index.html';
  let targetUrl = new URL('./index.html', self.location.origin).href;
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin === self.location.origin && (parsed.protocol === 'https:' || parsed.protocol === 'http:')) {
      targetUrl = parsed.href;
    }
  } catch {
    // Fall back to safe home URL
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      return null;
    }),
  );
});
