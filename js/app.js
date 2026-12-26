// bibo.run — Lean World Map, Peak Finder, Walk-Anywhere Router, Live Tracker, Summits & Multiplayer
import { createSocialController } from './social.js?v=134';
import { createSummitController, makePeakKey } from './summits.js?v=133';
import { createAmbientWalkers, isAmbientId } from './ambient-walkers.js?v=134';

const SUPABASE_URL = 'https://pqrrgnvjocofeazswerw.supabase.co';
const SUPABASE_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const AVATAR_BUCKET = 'bibo-avatars';
const SUMMIT_BUCKET = 'bibo-summits';
const TURNSTILE_SITE_KEY = '0x4AAAAAAG63Lkdf_hlMa3Wf';
const STRICT_REAL_DEVICE_GATE = Boolean(TURNSTILE_SITE_KEY);
const REALTIME_CHANNEL = STRICT_REAL_DEVICE_GATE ? 'bibo-world-map-v2' : 'bibo-world-map-v1';
const VERIFY_DEVICE_FN_URL = `${SUPABASE_URL}/functions/v1/verify-map-device`;

const STORE = {
  id: 'bibo_player_id_v1',
  name: 'bibo_player_name_v1',
  avatar: 'bibo_map_avatar_url_v1',
  social: 'bibo_map_social_v1',
  lastGps: 'bibo_last_gps_v1',
  summits: 'bibo_summits_v1',
  theme: 'bibo_map_theme_v1',
};

const MAP_THEMES = {
  light: {
    label: 'Daylight',
    styleUrl: 'https://tiles.openfreemap.org/styles/liberty',
    themeColor: '#f4eee2',
  },
  fiord: {
    label: 'Twilight',
    styleUrl: 'https://tiles.openfreemap.org/styles/fiord',
    themeColor: '#273144',
  },
  dark: {
    label: 'Night',
    styleUrl: 'https://tiles.openfreemap.org/styles/dark',
    themeColor: '#141814',
  },
};
const THEME_ORDER = ['light', 'fiord', 'dark'];
const DEFAULT_AVATAR = './assets/art/bibo-app-icon.jpg';

function genId() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : `p-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function saveJson(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}
function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, val) {
  try { localStorage.setItem(key, val); } catch {}
}

function formatElevationM(ele) {
  if (!Number.isFinite(ele)) return '';
  return `${Math.round(ele).toLocaleString('en-US')} m`;
}
function formatPeakDistance(distM) {
  if (!Number.isFinite(distM)) return '';
  return distM < 1000 ? `${Math.round(distM)} m` : `${(distM / 1000).toFixed(1)} km`;
}
function haversineM(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}
function formatDist(m) {
  return m < 1000 ? `${Math.round(m)} m away` : `${(m / 1000).toFixed(1)} km away`;
}
function formatCoords(lng, lat) {
  return `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
}
function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

// ---------------- Off-Main-Thread Rust WASM Geo Worker Bridge ----------------

let geoWorker = null;
let geoWorkerBroken = false;
let geoTaskSeq = 0;
const geoPending = new Map();

function getGeoWorker() {
  if (geoWorkerBroken || typeof Worker === 'undefined') return null;
  if (geoWorker) return geoWorker;
  try {
    geoWorker = new Worker('./js/geo-worker.js?v=125', { type: 'module' });
    geoWorker.onmessage = (e) => {
      const { id, ok, result, error } = e.data || {};
      const entry = geoPending.get(id);
      if (!entry) return;
      geoPending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'Geo worker failed'));
    };
    geoWorker.onerror = () => {
      geoWorkerBroken = true;
      try { geoWorker?.terminate(); } catch {}
      geoWorker = null;
      for (const [, entry] of geoPending) entry.reject(new Error('Geo worker crashed'));
      geoPending.clear();
    };
    return geoWorker;
  } catch {
    geoWorkerBroken = true;
    return null;
  }
}

let peakModPromise = null;
let routeModPromise = null;
function loadPeakMod() {
  return (peakModPromise ||= import('./peak-finder.js?v=125'));
}
function loadRouteMod() {
  return (routeModPromise ||= import('./astar-router.js?v=118'));
}

function readFastLocalPeak(lng, lat, radiusKm = 5) {
  try {
    const raw = localStorage.getItem('bibo_area_peak_v4');
    if (!raw) return undefined;
    const mapObj = JSON.parse(raw);
    const scale = radiusKm <= 10 ? 100 : 20;
    const entry = mapObj?.[`${radiusKm}:${Math.round(lat * scale)},${Math.round(lng * scale)}`];
    if (!entry || Date.now() - Number(entry.ts || 0) > 24 * 60 * 60 * 1000) return undefined;
    if (!entry.peak) return null;
    const d = haversineM([lng, lat], [entry.peak.lng, entry.peak.lat]);
    if (d > radiusKm * 1000) return undefined;
    return { ...entry.peak, distM: d };
  } catch {
    return undefined;
  }
}

function writeFastLocalPeak(lng, lat, peak, radiusKm = 5) {
  try {
    const raw = localStorage.getItem('bibo_area_peak_v4');
    const mapObj = raw ? JSON.parse(raw) : {};
    const scale = radiusKm <= 10 ? 100 : 20;
    const key = `${radiusKm}:${Math.round(lat * scale)},${Math.round(lng * scale)}`;
    mapObj[key] = {
      ts: Date.now(),
      peak: peak
        ? {
            name: peak.name || '',
            ele: peak.ele,
            lng: peak.lng,
            lat: peak.lat,
            peakClass: peak.peakClass || 'peak',
            source: peak.source || 'hybrid',
            radiusKm: peak.radiusKm || radiusKm,
          }
        : null,
    };
    const keys = Object.keys(mapObj);
    if (keys.length > 12) {
      keys.sort((a, b) => Number(mapObj[a]?.ts || 0) - Number(mapObj[b]?.ts || 0));
      for (const k of keys.slice(0, keys.length - 12)) delete mapObj[k];
    }
    localStorage.setItem('bibo_area_peak_v4', JSON.stringify(mapObj));
  } catch {}
}

async function findHighestPeakOffThread(lng, lat, { radiusKm = 5, fallbackRadiusKm = 5 } = {}) {
  const cached = readFastLocalPeak(lng, lat, radiusKm);
  if (cached !== undefined) return cached;

  const worker = getGeoWorker();
  if (worker) {
    try {
      const id = ++geoTaskSeq;
      const peak = await new Promise((resolve, reject) => {
        geoPending.set(id, { resolve, reject });
        worker.postMessage({ id, type: 'findPeak', lng, lat, radiusKm, fallbackRadiusKm });
      });
      if (peak) writeFastLocalPeak(lng, lat, peak, radiusKm);
      return peak;
    } catch {}
  }
  const mod = await loadPeakMod();
  return mod.findHighestPeakInArea(lng, lat, { radiusKm, fallbackRadiusKm });
}

async function findNextPeakOffThread(lng, lat, opts = {}) {
  const worker = getGeoWorker();
  if (worker) {
    try {
      const id = ++geoTaskSeq;
      return await new Promise((resolve, reject) => {
        geoPending.set(id, { resolve, reject });
        worker.postMessage({
          id,
          type: 'findNextPeak',
          lng,
          lat,
          mode: opts.mode || 'higher',
          currentPeak: opts.currentPeak || null,
          excludePeaks: opts.excludePeaks || [],
          minEle: opts.minEle,
          radiiKm: opts.radiiKm,
        });
      });
    } catch {}
  }
  const mod = await loadPeakMod();
  return mod.findNextPeakInArea(lng, lat, opts);
}

async function findClosestRouteOffThread(startLngLat, goalLngLat) {
  const worker = getGeoWorker();
  if (worker) {
    try {
      const id = ++geoTaskSeq;
      return await new Promise((resolve, reject) => {
        geoPending.set(id, { resolve, reject });
        worker.postMessage({ id, type: 'findRoute', startLngLat, goalLngLat });
      });
    } catch {}
  }
  const mod = await loadRouteMod();
  return mod.findClosestRouteAStar(startLngLat, goalLngLat);
}

// ---------------- Persistent Identity, Summits & Toast ----------------

let myId = storageGet(STORE.id);
if (!myId) {
  myId = genId();
  storageSet(STORE.id, myId);
}
let myName = storageGet(STORE.name) || `Walker-${myId.slice(0, 4).toUpperCase()}`;
let currentAvatarUrl = storageGet(STORE.avatar) || DEFAULT_AVATAR;

const toastEl = document.getElementById('toast');
let toastTimer = null;
function showToast(msg, durationMs = 2400) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), durationMs);
}

// ---------------- Motion Helpers (transitions.dev) ----------------

function getMotionMs(varName, fallback) {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(varName));
  return Number.isFinite(v) ? v : fallback;
}

function openAnimatedSurface(el) {
  if (!el) return;
  if (el._closeTimer) {
    clearTimeout(el._closeTimer);
    el._closeTimer = null;
  }
  el.inert = false;
  el.setAttribute('aria-hidden', 'false');
  el.classList.remove('is-closing');
  void el.offsetWidth;
  el.classList.add('is-open');
}

function closeAnimatedSurface(el, { durVar = '--modal-close-dur', fallbackMs = 150, clearChildren = false } = {}) {
  if (!el) return;
  const wasOpen = el.classList.contains('is-open');
  el.classList.remove('is-open');
  el.setAttribute('aria-hidden', 'true');
  el.inert = true;
  if (el._closeTimer) clearTimeout(el._closeTimer);
  if (wasOpen) {
    el.classList.add('is-closing');
    const ms = getMotionMs(durVar, fallbackMs);
    el._closeTimer = setTimeout(() => {
      el._closeTimer = null;
      el.classList.remove('is-closing');
      if (clearChildren && !el.classList.contains('is-open')) el.replaceChildren();
    }, ms + 20);
  } else if (clearChildren) {
    el.classList.remove('is-closing');
    el.replaceChildren();
  }
}

function popBadge(el) {
  if (!el) return;
  el.classList.remove('is-popping');
  void el.offsetWidth;
  el.classList.add('is-popping');
}

function setShimmerText(el, text, active) {
  if (!el) return;
  el.textContent = text;
  if (active) {
    el.dataset.text = text;
    el.classList.add('t-shimmer');
  } else {
    el.classList.remove('t-shimmer');
    delete el.dataset.text;
  }
}

// Enable :active press physics on iOS Safari
document.addEventListener('touchstart', () => {}, { passive: true });

const urlParams = new URLSearchParams(location.search);
const isEmbedded = urlParams.get('embed') === '1';

function parseInitialSharedLocation() {
  const latRaw = urlParams.get('lat');
  const lngRaw = urlParams.get('lng');
  if (latRaw === null || lngRaw === null || latRaw === '' || lngRaw === '') return null;
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  const label = (urlParams.get('label') || '').trim().slice(0, 48) || 'Shared Location';
  const sharedBy = (urlParams.get('by') || '').trim().slice(0, 24) || null;
  const focusKind = urlParams.get('focus') === 'player' ? 'player' : 'point';
  return { lng, lat, label, sharedBy, focusKind };
}
const initialSharedLoc = parseInitialSharedLocation();

// Install App button
const installAppBtn = document.getElementById('install-app-btn');
const isStandalone =
  window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
let deferredInstallPrompt = null;

if (installAppBtn) {
  if (isStandalone) installAppBtn.classList.add('hidden');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (!isStandalone) installAppBtn.classList.remove('hidden');
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installAppBtn.classList.add('hidden');
    showToast('Installed!');
  });
  installAppBtn.addEventListener('click', async () => {
    if (isEmbedded) {
      window.parent.postMessage({ type: 'bibo-install-app' }, location.origin);
      return;
    }
    if (deferredInstallPrompt) {
      const promptEvt = deferredInstallPrompt;
      deferredInstallPrompt = null;
      promptEvt.prompt();
      try {
        const { outcome } = await promptEvt.userChoice;
        if (outcome === 'accepted') {
          installAppBtn.classList.add('hidden');
          showToast('Installed!');
        }
      } catch {}
      return;
    }
    showToast(isIOS ? 'Tap Share → Add to Home Screen' : 'Browser menu → Install app');
  });
}

// ---------------- Profile Name (Inline Editor), Avatar & Summit Counter ----------------

const nameChip = document.getElementById('name-chip');
const nameEditInput = document.getElementById('name-edit-input');
const avatarImg = document.getElementById('avatar-img');
const avatarBtn = document.getElementById('avatar-btn');
const avatarInput = document.getElementById('avatar-input');
const gpsRadarEl = document.getElementById('gps-radar');
const gpsRadarAvatar = document.getElementById('gps-radar-avatar');
const gpsRadarChip = document.getElementById('gps-radar-chip');
const gpsRadarLabel = document.getElementById('gps-radar-label');

if (nameChip) nameChip.textContent = myName;
if (avatarImg) avatarImg.src = currentAvatarUrl;
if (gpsRadarAvatar) gpsRadarAvatar.src = currentAvatarUrl;

let gpsRadarState = 'hidden'; // 'hidden' | 'searching' | 'retry' | 'locked'
let gpsRadarHideTimer = null;

function setGpsRadarState(nextState) {
  if (!gpsRadarEl) return;
  if (initialSharedLoc || isAutomatedBrowser()) {
    nextState = 'hidden';
  }
  if (hasRealGps && nextState !== 'locked' && nextState !== 'hidden') {
    nextState = 'hidden';
  }
  if (gpsRadarState === nextState) return;
  gpsRadarState = nextState;
  clearTimeout(gpsRadarHideTimer);
  gpsRadarHideTimer = null;

  if (nextState === 'hidden') {
    gpsRadarEl.classList.remove('is-open', 'is-retry', 'is-locked');
    gpsRadarEl.setAttribute('aria-hidden', 'true');
    gpsRadarEl.inert = true;
    return;
  }

  gpsRadarEl.inert = false;
  gpsRadarEl.setAttribute('aria-hidden', 'false');
  gpsRadarEl.classList.add('is-open');
  gpsRadarEl.classList.toggle('is-retry', nextState === 'retry');
  gpsRadarEl.classList.toggle('is-locked', nextState === 'locked');

  if (gpsRadarLabel) {
    gpsRadarLabel.textContent =
      nextState === 'locked' ? 'LOCKED' : nextState === 'retry' ? 'TAP GPS' : 'GPS';
  }

  if (nextState === 'locked') {
    gpsRadarHideTimer = setTimeout(() => {
      setGpsRadarState('hidden');
    }, 520);
  }
}

gpsRadarChip?.addEventListener('click', (e) => {
  e.stopPropagation();
  setGpsRadarState('searching');
  locateUser({ fly: true, announce: true });
});

let userMarker = null;
let userPinEl = null;
let userPinImg = null;
let userPinLabel = null;
let userHeadingConeEl = null;
let lastHeadingDeg = null;

function updateMyUI() {
  if (nameChip) nameChip.textContent = myName;
  if (avatarImg) avatarImg.src = currentAvatarUrl;
  if (gpsRadarAvatar) gpsRadarAvatar.src = currentAvatarUrl;
  if (userPinImg) userPinImg.src = currentAvatarUrl;
  if (userPinLabel) userPinLabel.textContent = `${myName} (You)`;
}

// Inline rename (replaces native browser prompt())
function startInlineRename() {
  if (!nameChip || !nameEditInput) return;
  nameEditInput.value = myName;
  nameChip.classList.add('hidden');
  nameEditInput.classList.remove('hidden');
  nameEditInput.focus();
  nameEditInput.select();
}

function finishInlineRename(commit) {
  if (!nameChip || !nameEditInput || nameEditInput.classList.contains('hidden')) return;
  const cleaned = nameEditInput.value.trim().slice(0, 24);
  nameEditInput.classList.add('hidden');
  nameChip.classList.remove('hidden');
  if (commit && cleaned && cleaned !== myName) {
    myName = cleaned;
    storageSet(STORE.name, myName);
    updateMyUI();
    trackPresence();
    socialCtrl.persistPlayerProfile(myLngLat[0], myLngLat[1]);
    showToast(`Name: ${myName}`);
  }
}

nameChip?.addEventListener('click', startInlineRename);
nameEditInput?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    finishInlineRename(true);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    finishInlineRename(false);
  }
});
nameEditInput?.addEventListener('blur', () => finishInlineRename(true));

async function cropToSquareJpeg(file, size = 256) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const sx = (bitmap.width - side) / 2;
  const sy = (bitmap.height - side) / 2;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size);
  bitmap.close?.();
  return await new Promise((resolve, reject) => {
    c.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode image'))),
      'image/jpeg',
      0.84
    );
  });
}

avatarBtn?.addEventListener('click', () => avatarInput?.click());
avatarInput?.addEventListener('change', async () => {
  const file = avatarInput.files?.[0];
  avatarInput.value = '';
  if (!file) return;
  showToast('Uploading...');
  try {
    const blob = await cropToSquareJpeg(file, 256);
    const filename = `${genId()}.jpg`;
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${AVATAR_BUCKET}/${filename}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'image/jpeg',
      },
      body: blob,
    });
    if (!res.ok) throw new Error(`Upload failed (${res.status})`);
    currentAvatarUrl = `${SUPABASE_URL}/storage/v1/object/public/${AVATAR_BUCKET}/${filename}`;
    storageSet(STORE.avatar, currentAvatarUrl);
    updateMyUI();
    trackPresence();
    socialCtrl.persistPlayerProfile(myLngLat[0], myLngLat[1]);
    showToast('Saved!');
  } catch (err) {
    showToast(err?.message || 'Upload failed.');
  }
});

// ---------------- Map & GPS State ----------------

const savedLastGps = loadJson(STORE.lastGps, null);
let myLngLat =
  Array.isArray(savedLastGps) &&
  savedLastGps.length === 2 &&
  Number.isFinite(Number(savedLastGps[0])) &&
  Number.isFinite(Number(savedLastGps[1]))
    ? [Number(savedLastGps[0]), Number(savedLastGps[1])]
    : [139.7671, 35.6812];
let lastRealGpsLngLat = null;
let hasRealGps = false;
let mapLoaded = false;
let initialGpsCentered = false;
let lastGpsAccuracy = 30;
let authAccessToken = null;
let deviceVerifiedUntil = 0;
let verifyInFlight = null;
let lastServerHeartbeatAt = 0;
let lastServerFix = null;

function isAutomatedBrowser() {
  try { return Boolean(navigator.webdriver); } catch { return false; }
}
function isValidLocalGps(lng, lat, accuracy = 30) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return false;
  if (Math.abs(lat - 35.6812) < 0.000001 && Math.abs(lng - 139.7671) < 0.000001) return false;
  if (Number.isInteger(lat) && Number.isInteger(lng)) return false;
  const acc = Number(accuracy);
  if (Number.isFinite(acc) && (acc <= 0 || acc > 5000)) return false;
  return true;
}
function isValidRealGps(lng, lat, accuracy = 30) {
  if (!isValidLocalGps(lng, lat, accuracy)) return false;
  const acc = Number(accuracy);
  if (Number.isFinite(acc) && acc > 2500) return false;
  return true;
}
function isDeviceVerified() {
  if (!STRICT_REAL_DEVICE_GATE) return true;
  return Boolean(authAccessToken && deviceVerifiedUntil > Date.now());
}
function canSpawnBibo() {
  return hasRealGps && !isAutomatedBrowser() && isDeviceVerified();
}

let focusState = { type: 'self' };
let pointMarker = null;
let pointPinLabelEl = null;
let shareCardOpen = false;
let shareCardCoordsEl = null;

function resolveInitialTheme() {
  const domTheme = document.documentElement?.dataset?.theme;
  if (domTheme && MAP_THEMES[domTheme]) return domTheme;
  const saved = storageGet(STORE.theme);
  if (saved && MAP_THEMES[saved]) return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

let currentTheme = resolveInitialTheme();

function applyThemeMetadata(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', MAP_THEMES[theme]?.themeColor || '#f4eee2');
  const btn = document.getElementById('btn-theme-toggle');
  if (btn) {
    const label = MAP_THEMES[theme]?.label || 'Daylight';
    btn.title = `Map: ${label} (tap to switch)`;
    btn.setAttribute('aria-label', `Map theme ${label}, tap to switch`);
  }
}
applyThemeMetadata(currentTheme);

window.__biboLoader?.setStage('map', 'active', 'LOADING WORLD TILES...');
const map = new maplibregl.Map({
  container: 'world-map',
  style: MAP_THEMES[currentTheme].styleUrl,
  center: initialSharedLoc ? [initialSharedLoc.lng, initialSharedLoc.lat] : myLngLat,
  zoom: initialSharedLoc ? 16 : 14,
  pitch: 0,
  bearing: 0,
  attributionControl: true,
});

function setMapTheme(nextTheme, { announce = true } = {}) {
  if (!MAP_THEMES[nextTheme] || nextTheme === currentTheme) return;
  currentTheme = nextTheme;
  storageSet(STORE.theme, nextTheme);
  applyThemeMetadata(nextTheme);
  try {
    map.setStyle(MAP_THEMES[nextTheme].styleUrl);
  } catch {}
  if (announce) {
    showToast(`Map: ${MAP_THEMES[nextTheme].label}`);
  }
}

document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
  const idx = THEME_ORDER.indexOf(currentTheme);
  const next = THEME_ORDER[(idx + 1) % THEME_ORDER.length];
  setMapTheme(next, { announce: true });
});

function ensureMapSpotLayers() {
  if (!map.getSource?.('openmaptiles')) return;
  const isDark = currentTheme === 'dark';
  const isFiord = currentTheme === 'fiord';
  const isDarkMode = isDark || isFiord;
  const haloColor = isDark ? 'rgba(8, 10, 8, 0.92)' : isFiord ? 'rgba(24, 32, 48, 0.92)' : 'rgba(255, 255, 255, 0.9)';

  const nameExpr = [
    'case',
    ['has', 'name:nonlatin'],
    ['concat', ['get', 'name:latin'], '\n', ['get', 'name:nonlatin']],
    ['coalesce', ['get', 'name_en'], ['get', 'name']],
  ];

  // Subtle hiking path & park readability boost on dark/fiord basemaps
  if (isDarkMode) {
    try {
      if (map.getLayer?.('highway_path')) {
        map.setPaintProperty('highway_path', 'line-color', isDark ? '#7d7768' : '#a8b7d0');
      }
      if (isDark && map.getLayer?.('landuse_park')) {
        map.setPaintProperty('landuse_park', 'fill-color', '#16251a');
      }
    } catch {}
  }

  // Inject rich POI map spots & transit labels on Dark and Twilight (Fiord) styles
  // (OpenFreeMap's dark/fiord JSONs omit the `poi` source-layer even though the tiles include it)
  if (isDarkMode) {
    const spotDotColor = [
      'match',
      ['get', 'class'],
      ['park', 'campsite', 'pitch', 'garden', 'cemetery', 'zoo'],
      '#4ade80',
      ['rail', 'railway', 'bus', 'subway', 'tram', 'ferry', 'airport'],
      '#60a5fa',
      ['cafe', 'restaurant', 'fast_food', 'bar', 'pub', 'bakery', 'ice_cream'],
      '#f59e0b',
      '#e5e1d5',
    ];

    try {
      if (!map.getLayer?.('bibo-poi-dots')) {
        map.addLayer?.({
          id: 'bibo-poi-dots',
          type: 'circle',
          source: 'openmaptiles',
          'source-layer': 'poi',
          minzoom: 14,
          filter: [
            'all',
            ['match', ['geometry-type'], ['Point', 'MultiPoint'], true, false],
            ['any', ['has', 'name'], ['has', 'name_en'], ['has', 'name:latin']],
            ['<=', ['coalesce', ['get', 'rank'], 25], 20],
          ],
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 2.5, 17, 4.2],
            'circle-color': spotDotColor,
            'circle-stroke-color': isDark ? '#080a08' : '#182030',
            'circle-stroke-width': 1.4,
            'circle-opacity': 0.92,
          },
        });
      }

      const addPoiTextLayer = (id, minzoom, filter, textColor) => {
        if (map.getLayer?.(id)) return;
        map.addLayer?.({
          id,
          type: 'symbol',
          source: 'openmaptiles',
          'source-layer': 'poi',
          minzoom,
          filter,
          layout: {
            'text-field': nameExpr,
            'text-font': ['Noto Sans Regular'],
            'text-size': ['interpolate', ['linear'], ['zoom'], 14, 10.5, 17, 12],
            'text-anchor': 'top',
            'text-offset': [0, 0.55],
            'text-max-width': 9,
            'text-padding': 3,
          },
          paint: {
            'text-color': textColor,
            'text-halo-color': haloColor,
            'text-halo-width': 1.5,
            'text-halo-blur': 0.4,
          },
        });
      };

      const isPt = ['match', ['geometry-type'], ['Point', 'MultiPoint'], true, false];
      addPoiTextLayer(
        'bibo-poi-transit',
        13,
        ['all', isPt, ['match', ['get', 'class'], ['airport', 'bus', 'rail', 'railway', 'subway', 'ferry'], true, false]],
        '#93c5fd'
      );
      addPoiTextLayer(
        'bibo-poi-r1',
        14,
        ['all', isPt, ['>=', ['get', 'rank'], 1], ['<', ['get', 'rank'], 7]],
        isDark ? '#f1ede2' : '#f5f3ec'
      );
      addPoiTextLayer(
        'bibo-poi-r7',
        15.5,
        ['all', isPt, ['>=', ['get', 'rank'], 7], ['<', ['get', 'rank'], 20]],
        isDark ? '#dbd6c8' : '#e3e8f2'
      );
      addPoiTextLayer(
        'bibo-poi-r20',
        16.8,
        ['all', isPt, ['>=', ['get', 'rank'], 20]],
        isDark ? '#c4bfb2' : '#cfd7e6'
      );
    } catch {}
  }

  // Mountain peak labels across ALL 3 themes (Daylight, Twilight & Night)
  try {
    if (!map.getLayer?.('bibo-mountain-peaks')) {
      map.addLayer?.({
        id: 'bibo-mountain-peaks',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'mountain_peak',
        minzoom: 11,
        filter: ['match', ['geometry-type'], ['Point', 'MultiPoint'], true, false],
        layout: {
          'text-field': [
            'case',
            ['>', ['to-number', ['get', 'ele'], 0], 0],
            ['concat', '▲ ', ['coalesce', ['get', 'name_en'], ['get', 'name'], 'Peak'], ' · ', ['to-string', ['round', ['to-number', ['get', 'ele'], 0]]], ' m'],
            ['concat', '▲ ', ['coalesce', ['get', 'name_en'], ['get', 'name'], 'Peak']],
          ],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 11, 10, 15, 12],
          'text-max-width': 10,
          'text-padding': 4,
        },
        paint: {
          'text-color': isDarkMode ? '#f4b400' : '#4a3a10',
          'text-halo-color': haloColor,
          'text-halo-width': 1.6,
          'text-halo-blur': 0.4,
        },
      });
    }
  } catch {}
}

map.on('style.load', () => {
  ensureMapSpotLayers();
  ensurePeakRouteLayers();
  if (activeWalk) {
    renderActiveWalkOnMap(activeWalk, lastRealGpsLngLat || activeWalk.origin);
  }
  summitCtrl?.refreshConqueredFlagsOnMap?.({ allowBeforeIdle: true });
});

function normalizeDeg(deg) {
  return ((deg % 360) + 360) % 360;
}

function shortestAngleDelta(fromDeg, toDeg) {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

function getScreenOrientationDeg() {
  try {
    const ang = window.screen?.orientation?.angle ?? window.orientation ?? 0;
    return Number.isFinite(Number(ang)) ? normalizeDeg(Number(ang)) : 0;
  } catch {
    return 0;
  }
}

function getWalkForwardOffsetY() {
  return Math.round(Math.min(92, Math.max(48, (window.innerHeight || 720) * 0.11)));
}

let compassFollowMode = false;
let compassCentered = false;
let smoothedHeadingDeg = null;
let smoothedFollowPos = null;
let lastMagnetometerTs = 0;
let hasAbsoluteCompass = false;
let compassRafId = null;
let userZooming = false;

function syncCompassBtnUI() {
  const gpsBtn = document.getElementById('gps-locate-btn');
  if (!gpsBtn) return;
  gpsBtn.classList.toggle('compass-on', compassFollowMode);
  gpsBtn.setAttribute('aria-pressed', String(compassFollowMode));
  const label = compassFollowMode
    ? 'Compass follow ON — tap for North-up'
    : 'Recenter on my GPS location or enable compass follow';
  gpsBtn.setAttribute('aria-label', label);
  gpsBtn.title = compassFollowMode ? 'Compass follow ON (tap for North-up)' : 'My location / Compass follow';
}

function stopCompassRaf() {
  if (compassRafId !== null) {
    try { cancelAnimationFrame(compassRafId); } catch {}
    compassRafId = null;
  }
}

function stepCompassCamera() {
  compassRafId = null;
  if (!compassFollowMode || !mapLoaded || peakAnimStage || userZooming || !hasRealGps) return;
  if (typeof map.jumpTo !== 'function' || typeof map.getBearing !== 'function') return;

  const targetPos = lastRealGpsLngLat || myLngLat;
  if (!Array.isArray(targetPos)) return;
  if (!Array.isArray(smoothedFollowPos)) {
    smoothedFollowPos = [targetPos[0], targetPos[1]];
  }

  const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const posDistM = haversineM(smoothedFollowPos, targetPos);
  let posChanged = false;
  if (posDistM > 0.8) {
    if (reducedMotion || posDistM > 300) {
      smoothedFollowPos = [targetPos[0], targetPos[1]];
    } else {
      smoothedFollowPos = [
        smoothedFollowPos[0] + (targetPos[0] - smoothedFollowPos[0]) * 0.2,
        smoothedFollowPos[1] + (targetPos[1] - smoothedFollowPos[1]) * 0.2,
      ];
    }
    posChanged = true;
  }

  const curBearing = normalizeDeg(Number(map.getBearing() || 0));
  let nextBearing = curBearing;
  let bearingChanged = false;
  if (Number.isFinite(smoothedHeadingDeg)) {
    const delta = shortestAngleDelta(curBearing, smoothedHeadingDeg);
    if (Math.abs(delta) >= 0.7) {
      nextBearing = reducedMotion
        ? smoothedHeadingDeg
        : normalizeDeg(curBearing + delta * (Math.abs(delta) > 40 ? 0.3 : 0.22));
      bearingChanged = true;
    }
  }

  if (!posChanged && !bearingChanged) return;

  try {
    map.jumpTo({
      center: smoothedFollowPos,
      bearing: nextBearing,
      offset: [0, getWalkForwardOffsetY()],
    });
  } catch {}

  const remPos = haversineM(smoothedFollowPos, targetPos);
  const remBearing = Number.isFinite(smoothedHeadingDeg)
    ? Math.abs(shortestAngleDelta(nextBearing, smoothedHeadingDeg))
    : 0;
  if (!reducedMotion && (remPos > 1.2 || remBearing >= 0.7)) {
    compassRafId = requestAnimationFrame(stepCompassCamera);
  }
}

function scheduleCompassCameraSync({ force = false } = {}) {
  if (!compassFollowMode || !mapLoaded || peakAnimStage || userZooming || !hasRealGps) return;
  if (compassRafId !== null || typeof requestAnimationFrame !== 'function') return;
  if (!force) {
    const targetPos = lastRealGpsLngLat || myLngLat;
    const posMoved = Array.isArray(smoothedFollowPos) && Array.isArray(targetPos)
      ? haversineM(smoothedFollowPos, targetPos) > 1.5
      : true;
    const curBearing = typeof map.getBearing === 'function' ? normalizeDeg(Number(map.getBearing() || 0)) : 0;
    const bearingMoved = Number.isFinite(smoothedHeadingDeg)
      ? Math.abs(shortestAngleDelta(curBearing, smoothedHeadingDeg)) >= 1.3
      : false;
    if (!posMoved && !bearingMoved) return;
  }
  compassRafId = requestAnimationFrame(stepCompassCamera);
}

function setCompassFollowMode(enabled, { snapCamera = false, announce = false } = {}) {
  const next = Boolean(enabled);
  compassFollowMode = next;
  if (!next) {
    stopCompassRaf();
    smoothedFollowPos = null;
  } else {
    compassCentered = true;
    const livePos = lastRealGpsLngLat || myLngLat;
    if (Array.isArray(livePos)) smoothedFollowPos = [livePos[0], livePos[1]];
    requestCompassPermissionIfNeeded();
  }
  syncCompassBtnUI();

  if (next && snapCamera && hasRealGps && mapLoaded) {
    const livePos = lastRealGpsLngLat || myLngLat;
    const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const targetBearing = Number.isFinite(smoothedHeadingDeg)
      ? smoothedHeadingDeg
      : activeWalk
        ? computePathStartBearing(livePos, activeWalk.route, activeWalk.target)
        : normalizeDeg(Number(map.getBearing?.() || 0));
    try {
      map.flyTo({
        center: livePos,
        zoom: Math.max(map.getZoom?.() || 16, 17),
        pitch: reducedMotion ? 0 : 48,
        bearing: targetBearing,
        offset: [0, getWalkForwardOffsetY()],
        duration: reducedMotion ? 300 : 700,
        essential: true,
      });
    } catch {}
  } else if (next) {
    scheduleCompassCameraSync({ force: true });
  }

  if (announce) {
    showToast(next ? 'Compass follow ON — map rotates with phone' : 'North-up map');
  }
}

function feedHeadingSample(rawDeg, { fromGps = false } = {}) {
  if (!Number.isFinite(rawDeg)) return;
  const now = Date.now();
  if (fromGps && now - lastMagnetometerTs < 2500) return; // Prefer live magnetometer over GPS course
  if (!fromGps) lastMagnetometerTs = now;

  const target = normalizeDeg(rawDeg);
  if (!Number.isFinite(smoothedHeadingDeg)) {
    smoothedHeadingDeg = target;
  } else {
    const delta = shortestAngleDelta(smoothedHeadingDeg, target);
    if (Math.abs(delta) < 0.9) return; // Micro-jitter deadband
    const alpha = Math.abs(delta) > 35 ? 0.34 : 0.18;
    smoothedHeadingDeg = normalizeDeg(smoothedHeadingDeg + delta * alpha);
  }

  lastHeadingDeg = smoothedHeadingDeg;
  applyHeadingCone();
  updateTrailStartGuidance();
  scheduleCompassCameraSync();
}

function applyHeadingCone() {
  if (!userHeadingConeEl) return;
  if (!Number.isFinite(lastHeadingDeg)) {
    userHeadingConeEl.classList.remove('active');
    return;
  }
  const mapBearing = typeof map.getBearing === 'function' ? Number(map.getBearing() || 0) : 0;
  const rel = normalizeDeg(lastHeadingDeg - mapBearing);
  userHeadingConeEl.style.transform = `rotate(${rel.toFixed(1)}deg)`;
  userHeadingConeEl.classList.add('active');
}

map.on('rotate', applyHeadingCone);

// Live compass heading via DeviceOrientation (iOS webkitCompassHeading + Android absolute + screen orientation)
let compassListenerAttached = false;
function onDeviceOrientationHeading(e) {
  let deg = null;
  if (Number.isFinite(e?.webkitCompassHeading)) {
    deg = e.webkitCompassHeading + getScreenOrientationDeg();
    hasAbsoluteCompass = true;
  } else if (e?.absolute === true && Number.isFinite(e?.alpha)) {
    deg = 360 - e.alpha + getScreenOrientationDeg();
    hasAbsoluteCompass = true;
  } else if (!hasAbsoluteCompass && Number.isFinite(e?.alpha)) {
    deg = 360 - e.alpha + getScreenOrientationDeg();
  }
  if (Number.isFinite(deg)) {
    feedHeadingSample(deg, { fromGps: false });
  }
}

function attachCompassListeners() {
  if (compassListenerAttached || typeof window === 'undefined') return;
  compassListenerAttached = true;
  window.addEventListener('deviceorientationabsolute', onDeviceOrientationHeading, true);
  window.addEventListener('deviceorientation', onDeviceOrientationHeading, true);
}

function requestCompassPermissionIfNeeded() {
  if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) return;
  if (compassListenerAttached) return;
  if (typeof window.DeviceOrientationEvent?.requestPermission === 'function') {
    window.DeviceOrientationEvent.requestPermission()
      .then((res) => { if (res === 'granted') attachCompassListeners(); })
      .catch(() => {});
  } else {
    attachCompassListeners();
  }
}

function setupCompassHeading() {
  if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) return;
  if (typeof window.DeviceOrientationEvent?.requestPermission !== 'function') {
    attachCompassListeners();
  }
}
setupCompassHeading();

function placeUserPin(lng, lat) {
  myLngLat = [lng, lat];
  if (!userMarker) {
    const el = document.createElement('div');
    el.className = 'sq-pin user';
    userPinEl = el;
    userHeadingConeEl = document.createElement('span');
    userHeadingConeEl.className = 'heading-cone';
    userPinLabel = document.createElement('span');
    userPinLabel.className = 'pin-label';
    userPinLabel.textContent = `${myName} (You)`;
    userPinImg = document.createElement('img');
    userPinImg.src = currentAvatarUrl;
    userPinImg.alt = 'You';
    el.appendChild(userHeadingConeEl);
    el.appendChild(userPinLabel);
    el.appendChild(userPinImg);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      focusSelf({ fly: true, announce: true });
    });
    userMarker = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).addTo(map);
    applyHeadingCone();
  } else {
    userMarker.setLngLat([lng, lat]);
  }
  syncFocusVisuals();
  refreshShareCardCoords();
}

// ---------------- Live Peers & Social Controller ----------------

const peers = new Map();
const realPeers = new Map();
const peerMarkers = new Map();
let channelConnected = false;

const ambientWalkers = createAmbientWalkers({
  maxWalkers: 5,
  minDistM: 2000,
  maxDistM: 4000,
  haversineM,
});
let ambientTimerId = null;

function rebuildPeersAndMarkers() {
  peers.clear();
  for (const [id, p] of realPeers.entries()) {
    peers.set(id, p);
  }
  const refPos = lastRealGpsLngLat || (hasRealGps ? myLngLat : null);
  if (refPos && !isAutomatedBrowser()) {
    const ambList = ambientWalkers.tick(refPos, {
      realPeerCount: realPeers.size,
      areaPeak: areaHighestPeak,
    });
    for (const w of ambList) {
      if (!peers.has(w.id)) peers.set(w.id, w);
    }
  }
  syncPeerMarkers();
}

function startAmbientWalkersLoop() {
  if (ambientTimerId !== null || isAutomatedBrowser()) return;
  ambientTimerId = setInterval(() => {
    if (!isPageActive() || !hasRealGps || !mapLoaded) return;
    rebuildPeersAndMarkers();
  }, 1200);
}

function stopAmbientWalkersLoop() {
  if (ambientTimerId !== null) {
    clearInterval(ambientTimerId);
    ambientTimerId = null;
  }
}

const tabId = genId();
let parentHidden = false;
let yieldedToOtherTab = false;
let pageUnloading = false;
let geoWatchId = null;
let lastGeoBroadcast = 0;
let channel = null;
let channelJoinedVerified = false;

function isPageActive() {
  return !pageUnloading && !parentHidden && !yieldedToOtherTab;
}

let supabaseClient = null;
let supabaseClientPromise = null;
function getSupabaseClient() {
  if (supabaseClient) return Promise.resolve(supabaseClient);
  if (!supabaseClientPromise) {
    supabaseClientPromise = (async () => {
      let mod;
      try {
        mod = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
      } catch {
        mod = await import('https://esm.sh/@supabase/supabase-js@2');
      }
      supabaseClient = mod.createClient(SUPABASE_URL, SUPABASE_KEY, {
        realtime: { params: { eventsPerSecond: 5 } },
      });
      return supabaseClient;
    })().catch((err) => {
      supabaseClientPromise = null;
      throw err;
    });
  }
  return supabaseClientPromise;
}

const playerCard = document.getElementById('player-card');
const shareCard = document.getElementById('share-card');
const shareLocBtn = document.getElementById('share-loc-btn');
const shareBtnLabel = document.getElementById('share-btn-label');

function closePlayerCard({ resetFocus = true } = {}) {
  const wasPeer = focusState.type === 'peer';
  socialCtrl.clearSelectedPeerId();
  closeAnimatedSurface(playerCard, { durVar: '--modal-close-dur', fallbackMs: 150, clearChildren: true });
  if (resetFocus && wasPeer) {
    focusState = { type: 'self' };
    syncFocusVisuals();
  }
}

function closeShareCard() {
  shareCardOpen = false;
  shareCardCoordsEl = null;
  closeAnimatedSurface(shareCard, { durVar: '--modal-close-dur', fallbackMs: 150, clearChildren: true });
}

const socialCtrl = createSocialController({
  supabaseUrl: SUPABASE_URL,
  supabaseKey: SUPABASE_KEY,
  defaultAvatar: DEFAULT_AVATAR,
  storageKey: STORE.social,
  map,
  peers,
  getIdentity: () => ({ myId, myName, currentAvatarUrl }),
  getMyLngLat: () => myLngLat,
  getChannel: () => channel,
  getSupabaseClient,
  getFocusedTarget,
  focusPoint,
  clearPointPin,
  closeShareCard,
  closePlayerCard,
  setFocusPeer: (peerId) => { focusState = { type: 'peer', peerId }; },
  syncFocusVisuals,
  syncPeerMarkers,
  onWalkToPeer: (peerId, live) => {
    startWalkToTarget({
      kind: 'peer',
      peerId,
      name: live?.name || socialCtrl.getPeerProfile(peerId).name,
      lng: live.lng,
      lat: live.lat,
    });
  },
  getPeerSummary: (peerId, live) => summitCtrl?.getPeerSummary(peerId, live) || null,
  onOpenPeakFromChat: (peak) => {
    if (!peak || !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat)) return;
    map.flyTo({ center: [peak.lng, peak.lat], zoom: 14.5, speed: 1.5 });
    summitCtrl?.openPeakRegister(peak);
  },
  closeOtherOverlays: (except) => closeOtherOverlays(except),
  showToast,
  haversineM,
  formatDist,
  formatCoords,
  formatTime,
  genId,
  loadJson,
  saveJson,
});

function closeOtherOverlays(except = '') {
  if (except !== 'search' && searchOpen) closeSearchPanel();
  if (except !== 'share' && shareCardOpen) { closeShareCard(); updatePointActionBar(); }
  if (except !== 'social' && socialCtrl.isPanelOpen()) socialCtrl.closePanel();
  if (except !== 'player' && socialCtrl.getSelectedPeerId()) closePlayerCard({ resetFocus: true });
  if (except !== 'summitModal' && summitCtrl?.isSummitModalOpen()) summitCtrl.closeSummitModal();
  if (except !== 'peakCard' && summitCtrl?.isPeakCardOpen()) summitCtrl.closePeakRegister();
  if (except !== 'passport' && summitCtrl?.isPassportOpen()) summitCtrl.closePassport();
  if (except !== 'trailStart') hideTrailStartBanner();
}

const summitCtrl = createSummitController({
  supabaseUrl: SUPABASE_URL,
  supabaseKey: SUPABASE_KEY,
  summitBucket: SUMMIT_BUCKET,
  defaultAvatar: DEFAULT_AVATAR,
  storageKey: STORE.summits,
  map,
  getIdentity: () => ({ myId, myName, currentAvatarUrl }),
  getAuthToken: () => authAccessToken,
  ensureAuthSession,
  verifyRealDeviceForSpawn,
  callVerifyDevice,
  isDeviceVerified,
  getGpsState: () => ({ myLngLat, lastRealGpsLngLat, hasRealGps, lastGpsAccuracy }),
  getActiveWalk: () => activeWalk,
  getChannel: () => channel,
  isFriend: (id) => socialCtrl.isFriend(id),
  getFriends: () =>
    Object.keys(socialCtrl.social.friends)
      .filter((id) => !socialCtrl.social.blocked[id])
      .map((id) => socialCtrl.getPeerProfile(id)),
  getPeerProfile: (id) => socialCtrl.getPeerProfile(id),
  sendSummitToFriend: (peerId, record) => socialCtrl.sendSummitToFriend(peerId, record),
  openAnimatedSurface,
  closeAnimatedSurface,
  popBadge,
  closeOtherOverlays,
  onStartWalkBack: (originLngLat) => {
    startWalkToTarget({
      kind: 'point',
      name: 'Start Point (Walk Back)',
      lng: originLngLat[0],
      lat: originLngLat[1],
    });
  },
  onStartNextPeak: (mode, currentPeak, excludePeaks) => {
    activateNextPeakQuest(mode, currentPeak, excludePeaks);
  },
  onWalkToPeak: (peak) => {
    startWalkToPeakTarget(peak);
  },
  onTriggerFindPeak: () => activateFindPeakAndRoute(),
  onPeakCrownLoaded: (peakKey, peakMeta) => updatePeakPinCrown(peakKey, peakMeta),
  onStatsChanged: () => {
    trackPresence();
    renderFindPeakButton();
  },
  showToast,
  haversineM,
  formatElevationM,
  formatPeakDistance,
  formatCoords,
  loadJson,
  saveJson,
  genId,
});

function syncPeerMarkers() {
  const activeIds = new Set();
  const colocatedPeers = [];
  for (const [id, p] of peers.entries()) {
    if (id === myId || socialCtrl.social.blocked[id]) continue;
    if (!Number.isFinite(p.lng) || !Number.isFinite(p.lat)) continue;
    activeIds.add(id);

    let entry = peerMarkers.get(id);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'sq-pin';
      const label = document.createElement('span');
      label.className = 'pin-label';
      const dot = document.createElement('span');
      dot.className = 'pin-dot';
      const img = document.createElement('img');
      img.alt = p.name;
      el.appendChild(label);
      el.appendChild(dot);
      el.appendChild(img);
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        socialCtrl.openPlayerCard(id);
      });
      const marker = new maplibregl.Marker({ element: el }).setLngLat([p.lng, p.lat]).addTo(map);
      entry = { marker, el, img, label, avatarSrc: '', labelText: '' };
      peerMarkers.set(id, entry);
    }
    entry.el.classList.toggle('friend', socialCtrl.isFriend(id));
    const nextAvatar = p.avatarUrl || DEFAULT_AVATAR;
    if (entry.avatarSrc !== nextAvatar) {
      entry.avatarSrc = nextAvatar;
      entry.img.src = nextAvatar;
    }
    const nextLabel = p.name || 'Walker';
    if (entry.labelText !== nextLabel) {
      entry.labelText = nextLabel;
      entry.label.textContent = nextLabel;
    }
    entry.marker.setLngLat([p.lng, p.lat]);

    // Prevent peers in the exact same spot from hiding completely under your own pin
    const nearSelf = hasRealGps && haversineM(myLngLat, [p.lng, p.lat]) < 15;
    if (nearSelf) {
      colocatedPeers.push(entry);
    } else {
      entry.marker.setOffset([0, 0]);
    }
  }

  if (colocatedPeers.length) {
    colocatedPeers.forEach((entry, idx) => {
      const angle = (idx / Math.max(1, colocatedPeers.length)) * Math.PI * 2 + Math.PI / 6;
      const dx = Math.round(Math.cos(angle) * 38);
      const dy = Math.round(Math.sin(angle) * 26);
      entry.marker.setOffset([dx, dy]);
    });
  }

  for (const [id, entry] of peerMarkers.entries()) {
    if (!activeIds.has(id)) {
      entry.marker.remove();
      peerMarkers.delete(id);
    }
  }

  document.getElementById('online-dot')?.classList.toggle('off', !channelConnected);
  const onlineCountEl = document.getElementById('online-count');
  if (onlineCountEl) {
    onlineCountEl.textContent = activeIds.size > 0 ? `FRIENDS · ${activeIds.size} LIVE` : 'FRIENDS';
  }
  syncFocusVisuals();
  refreshShareCardCoords();
}

// ---------------- Turnstile, Auth, Device Verification & Realtime ----------------

let turnstileLoadPromise = null;
let turnstileWidgetId = null;
let turnstileResolve = null;
let turnstileReject = null;

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (turnstileLoadPromise) return turnstileLoadPromise;
  turnstileLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('Turnstile failed')));
    s.onerror = () => reject(new Error('Turnstile blocked'));
    document.head.appendChild(s);
  });
  return turnstileLoadPromise;
}

async function getFreshTurnstileToken() {
  if (!TURNSTILE_SITE_KEY) return '';
  const ts = await loadTurnstileScript();
  const slot = document.getElementById('turnstile-slot');
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      turnstileResolve = null;
      turnstileReject = null;
      reject(new Error('Device check timed out'));
    }, 15000);
    turnstileResolve = (tok) => {
      clearTimeout(timer);
      turnstileResolve = null;
      turnstileReject = null;
      resolve(tok);
    };
    turnstileReject = (err) => {
      clearTimeout(timer);
      turnstileResolve = null;
      turnstileReject = null;
      reject(err);
    };
    if (turnstileWidgetId === null) {
      turnstileWidgetId = ts.render(slot, {
        sitekey: TURNSTILE_SITE_KEY,
        execution: 'execute',
        appearance: 'interaction-only',
        callback: (token) => turnstileResolve?.(token),
        'error-callback': () => turnstileReject?.(new Error('Device check failed')),
        'expired-callback': () => turnstileReject?.(new Error('Device check expired')),
      });
    } else {
      ts.reset(turnstileWidgetId);
    }
    ts.execute(turnstileWidgetId);
  });
}

let authInFlight = null;
async function ensureAuthSession() {
  if (authInFlight) return authInFlight;
  authInFlight = (async () => {
    try {
      const sb = await getSupabaseClient();
      const { data: existing } = await sb.auth.getSession();
      let session = existing?.session || null;
      if (!session) {
        const { data, error } = await sb.auth.signInAnonymously();
        if (error || !data?.session) {
          throw new Error(error?.message || 'Could not authenticate device');
        }
        session = data.session;
      }
      authAccessToken = session.access_token;
      if (session.user?.id && session.user.id !== myId) {
        myId = session.user.id;
        storageSet(STORE.id, myId);
        if (!storageGet(STORE.name)) {
          myName = `Walker-${myId.slice(0, 4).toUpperCase()}`;
          updateMyUI();
        }
      }
      try { await sb.realtime.setAuth(authAccessToken); } catch {}
      // Sync offline friend requests, messages & Summit Passport once identity is confirmed
      socialCtrl.persistPlayerProfile(hasRealGps ? myLngLat[0] : null, hasRealGps ? myLngLat[1] : null);
      socialCtrl.syncFromSupabase();
      summitCtrl.syncPassportFromSupabase();
      return session;
    } finally {
      authInFlight = null;
    }
  })();
  return authInFlight;
}

async function callVerifyDevice(payload, { keepalive = false } = {}) {
  if (!authAccessToken) return { ok: false, error: 'Not authenticated' };
  const res = await fetch(VERIFY_DEVICE_FN_URL, {
    method: 'POST',
    keepalive,
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${authAccessToken}`,
    },
    body: JSON.stringify(payload),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  return { status: res.status, ...data };
}

let lastVerifyFailAt = 0;

async function verifyRealDeviceForSpawn(lng, lat, accuracy, { announce = false, force = false } = {}) {
  if (!STRICT_REAL_DEVICE_GATE) return true;
  if (isAutomatedBrowser()) {
    if (announce) showToast('Automated browsers cannot spawn');
    return false;
  }
  if (verifyInFlight) return verifyInFlight;
  if (!force && !announce && lastVerifyFailAt && Date.now() - lastVerifyFailAt < 12000) {
    return false;
  }
  verifyInFlight = (async () => {
    try {
      const [, turnstileToken] = await Promise.all([
        ensureAuthSession(),
        TURNSTILE_SITE_KEY ? getFreshTurnstileToken() : Promise.resolve(''),
      ]);
      const res = await callVerifyDevice({ action: 'verify', turnstileToken, lat, lng, accuracy });
      if (!res.ok) {
        deviceVerifiedUntil = 0;
        lastVerifyFailAt = Date.now();
        window.__biboLoader?.setStage('live', 'skip');
        if (announce || res.status === 403 || res.status === 429) {
          showToast(res.error || 'Device verification failed');
        }
        return false;
      }
      lastVerifyFailAt = 0;
      deviceVerifiedUntil = Date.parse(res.verifiedUntil) || (Date.now() + 18 * 60 * 1000);
      lastServerHeartbeatAt = Date.now();
      lastServerFix = [lng, lat];
      if (!channel || !channelJoinedVerified || !channelConnected) {
        await reconnectRealtimeChannel();
      } else {
        await trackPresence();
      }
      window.__biboLoader?.setStage('live', 'done');
      return true;
    } catch (err) {
      deviceVerifiedUntil = 0;
      lastVerifyFailAt = Date.now();
      window.__biboLoader?.setStage('live', 'skip');
      if (announce) showToast(err?.message || 'Verification failed');
      return false;
    } finally {
      verifyInFlight = null;
    }
  })();
  return verifyInFlight;
}

async function maybeSendDeviceHeartbeat(lng, lat, accuracy) {
  if (!STRICT_REAL_DEVICE_GATE || !isDeviceVerified() || !isPageActive()) return;
  const now = Date.now();
  const movedM = lastServerFix ? haversineM(lastServerFix, [lng, lat]) : Infinity;
  const expiringSoon = deviceVerifiedUntil - now < 5 * 60 * 1000;
  if (now - lastServerHeartbeatAt < 180_000 && movedM < 150 && !expiringSoon) return;
  lastServerHeartbeatAt = now;
  const res = await callVerifyDevice({ action: 'heartbeat', lat, lng, accuracy });
  if (res.ok) {
    deviceVerifiedUntil = Date.parse(res.verifiedUntil) || (Date.now() + 18 * 60 * 1000);
    lastServerFix = [lng, lat];
  } else if (res.code === 'reverify_required') {
    deviceVerifiedUntil = 0;
    await verifyRealDeviceForSpawn(lng, lat, accuracy);
  } else if (res.status === 403 || res.status === 422) {
    deviceVerifiedUntil = 0;
    untrackPresence();
    showToast(res.error || 'Location check failed');
  }
}

function sendDeviceLeave() {
  if (!STRICT_REAL_DEVICE_GATE || !authAccessToken) return;
  deviceVerifiedUntil = 0;
  callVerifyDevice({ action: 'leave' }, { keepalive: true }).catch(() => {});
}

async function trackPresence() {
  if (!channel || !channelConnected || !isPageActive() || !canSpawnBibo()) return;
  try {
    const myStats = summitCtrl?.computeStats?.() || { summitCount: 0, highestEle: 0 };
    await channel.track({
      id: myId,
      name: myName.slice(0, 24),
      avatarUrl: currentAvatarUrl,
      lng: myLngLat[0],
      lat: myLngLat[1],
      summits: myStats.summitCount || 0,
      highestEle: myStats.highestEle || 0,
      ts: Date.now(),
    });
  } catch {}
}

function untrackPresence() {
  if (!channel || !channelConnected) return;
  try {
    const res = channel.untrack();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {}
}

let reconnectRetryTimer = null;

async function reconnectRealtimeChannel() {
  clearTimeout(reconnectRetryTimer);
  reconnectRetryTimer = null;
  if (connectChannelPromise) {
    try { await connectChannelPromise; } catch {}
  }
  if (channel) {
    channelConnected = false;
    channelJoinedVerified = false;
    const prev = channel;
    channel = null;
    try {
      if (supabaseClient) await supabaseClient.removeChannel?.(prev);
    } catch {}
  }
  return connectRealtimeChannel();
}

let connectChannelPromise = null;
async function connectRealtimeChannel() {
  if (channel && channelConnected) return channel;
  if (connectChannelPromise) return connectChannelPromise;
  connectChannelPromise = (async () => {
    const sb = await getSupabaseClient();
    if (STRICT_REAL_DEVICE_GATE && !authAccessToken) {
      try { await ensureAuthSession(); } catch {}
    }
    if (authAccessToken) {
      try { await sb.realtime.setAuth(authAccessToken); } catch {}
    }
    if (channel && channelConnected) return channel;
    const verifiedAtJoin = isDeviceVerified();
    channelJoinedVerified = verifiedAtJoin;
    const chCfg = {
      presence: { key: myId },
      broadcast: { self: false },
    };
    if (STRICT_REAL_DEVICE_GATE) chCfg.private = true;
    const ch = sb.channel(REALTIME_CHANNEL, { config: chCfg });
    channel = ch;

    let resolveSubscribed = null;
    const subscribedPromise = new Promise((resolve) => {
      resolveSubscribed = resolve;
      setTimeout(() => resolve(false), 6000);
    });

    ch
      .on('presence', { event: 'sync' }, () => {
        if (channel !== ch) return;
        const state = ch.presenceState();
        realPeers.clear();
        for (const key of Object.keys(state)) {
          if (key === myId) continue;
          const list = state[key];
          if (!Array.isArray(list) || !list.length) continue;
          const latest = list[list.length - 1];
          if (!latest || !latest.id || latest.id === myId) continue;
          const p = {
            id: String(latest.id),
            name: String(latest.name || 'Walker').slice(0, 24),
            avatarUrl: typeof latest.avatarUrl === 'string' ? latest.avatarUrl : DEFAULT_AVATAR,
            lng: Number(latest.lng),
            lat: Number(latest.lat),
            summits: Number(latest.summits || 0),
            highestEle: Number(latest.highestEle || 0),
            ts: Number(latest.ts) || Date.now(),
          };
          realPeers.set(p.id, p);
          if (socialCtrl.social.friends[p.id]) {
            socialCtrl.social.friends[p.id] = {
              ...socialCtrl.social.friends[p.id],
              name: p.name,
              avatarUrl: p.avatarUrl,
              lng: p.lng,
              lat: p.lat,
              lastSeen: Date.now(),
            };
          }
        }
        socialCtrl.persistSocial();
        rebuildPeersAndMarkers();
        const summaryIds = [...realPeers.keys(), ...Object.keys(socialCtrl.social.friends)].filter((id) => !isAmbientId(id));
        if (summaryIds.length) summitCtrl.fetchPeerSummaries(summaryIds);
        if (socialCtrl.isPanelOpen() && !socialCtrl.isViewingThread()) socialCtrl.renderPanel();
      })
      .on('broadcast', { event: 'friend_request' }, ({ payload }) => socialCtrl.handleIncomingFriendRequest(payload))
      .on('broadcast', { event: 'friend_accept' }, ({ payload }) => socialCtrl.handleIncomingFriendAccept(payload))
      .on('broadcast', { event: 'dm' }, ({ payload }) => socialCtrl.handleIncomingDm(payload))
      .on('broadcast', { event: 'summit_flare' }, ({ payload }) => summitCtrl.handleIncomingSummitFlare(payload))
      .on('broadcast', { event: 'summit_cheer' }, ({ payload }) => summitCtrl.handleIncomingSummitCheer(payload))
      .subscribe(async (status) => {
        if (channel !== ch) return;
        channelConnected = status === 'SUBSCRIBED';
        document.getElementById('online-dot')?.classList.toggle('off', !channelConnected);
        if (channelConnected) {
          resolveSubscribed?.(true);
          resolveSubscribed = null;
          if (!STRICT_REAL_DEVICE_GATE || channelJoinedVerified) {
            window.__biboLoader?.setStage('live', 'done');
          }
          if (isPageActive()) {
            try { tabBus?.postMessage({ type: 'claim', tabId, playerId: myId }); } catch {}
            await trackPresence();
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          channelJoinedVerified = false;
          resolveSubscribed?.(false);
          resolveSubscribed = null;
          if (isPageActive() && !reconnectRetryTimer) {
            reconnectRetryTimer = setTimeout(() => {
              reconnectRetryTimer = null;
              if (isPageActive()) reconnectRealtimeChannel().catch(() => {});
            }, 2500);
          }
        }
      });

    await subscribedPromise;
    return ch;
  })().finally(() => {
    connectChannelPromise = null;
  });
  return connectChannelPromise;
}

if (!STRICT_REAL_DEVICE_GATE) {
  connectRealtimeChannel();
}

// ---------------- Peak Finder, Walk-Anywhere Routing & Live Walk Tracker ----------------

const findPeakBtn = document.getElementById('btn-find-peak');
const findPeakTitle = document.getElementById('find-peak-title');
const findPeakSub = document.getElementById('find-peak-sub');
const clearPeakRouteBtn = document.getElementById('btn-clear-peak-route');
const pointActionBar = document.getElementById('point-action-bar');
const pointActionLabel = document.getElementById('point-action-label');
const pointWalkBtn = document.getElementById('btn-point-walk');
const pointPeakBtn = document.getElementById('btn-point-peak');
const pointClearBtn = document.getElementById('btn-point-clear');

const PEAK_ROUTE_SOURCE = 'bibo-peak-route';
const PEAK_RADIUS_SOURCE = 'bibo-peak-radius';
const PEAK_RADIUS_KM = 5;
const PEAK_RADIUS_M = PEAK_RADIUS_KM * 1000;

let areaHighestPeak = null;
let lastPeakQueryLngLat = null;
let peakQuerySeq = 0;

// Unified active walk state: supports 'peak', 'point', or 'peer' destinations!
let activeWalk = null; // { kind: 'peak'|'point'|'peer', target: { name, lng, lat, ele?, peerId? }, route, origin, radiusCenter?, radiusKm?, startedAt?, trackedDistM?, lastTrackLngLat?, summited?, liveProgress? }
let peakMarker = null;
let peakPinEl = null;
let peakPinLabelEl = null;
let peakPinCrownEl = null;
let peakMarkerKey = '';
let routeSeq = 0;
let findPeakBusy = false;
let pendingFindPeakAction = false;
let peakAnimSeq = 0;
let peakAnimStage = null;
let peakAnimRaf = null;
let peakAnimTimer = null;
let peakAnimActiveArgs = null;

function buildCircleRingCoords(centerLngLat, radiusM, steps = 72) {
  const [lng, lat] = centerLngLat;
  const latRad = (lat * Math.PI) / 180;
  const dLat = (radiusM / 6371000) * (180 / Math.PI);
  const dLng = dLat / Math.max(0.15, Math.cos(latRad));
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    ring.push([lng + Math.cos(theta) * dLng, lat + Math.sin(theta) * dLat]);
  }
  return ring;
}

function buildPeakRadiusGeoJson(centerLngLat, radiusM = PEAK_RADIUS_M) {
  if (!centerLngLat) return { type: 'FeatureCollection', features: [] };
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { kind: 'radius' },
        geometry: { type: 'Polygon', coordinates: [buildCircleRingCoords(centerLngLat, radiusM)] },
      },
    ],
  };
}

// Live Walk Tracker: projects live GPS onto active route to trim walked segment & compute live remaining distance/ETA
function computeLiveRouteProgress(route, userLngLat, goalLngLat) {
  const coords = route?.coords;
  if (!Array.isArray(coords) || coords.length < 2 || !userLngLat) return null;

  let bestSeg = 0;
  let bestT = 0;
  let bestDist = Infinity;
  let bestProj = coords[0];

  const [ux, uy] = userLngLat;
  for (let i = 0; i < coords.length - 1; i++) {
    const [ax, ay] = coords[i];
    const [bx, by] = coords[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((ux - ax) * dx + (uy - ay) * dy) / len2)) : 0;
    const px = ax + dx * t;
    const py = ay + dy * t;
    const d = haversineM(userLngLat, [px, py]);
    if (d < bestDist) {
      bestDist = d;
      bestSeg = i;
      bestT = t;
      bestProj = [px, py];
    }
  }

  // Only split walked vs remaining when user is reasonably near the trail (<= 140m)
  if (bestDist > 140) {
    const directRem = goalLngLat ? haversineM(userLngLat, goalLngLat) : route.distanceM;
    return {
      walkedCoords: null,
      remainingCoords: coords,
      remainingM: Math.max(directRem, route.distanceM || 0),
      remainingS: route.durationS || Math.round((route.distanceM || directRem) / 1.25),
      offRoute: true,
    };
  }

  const walkedCoords = coords.slice(0, bestSeg + 1);
  walkedCoords.push(bestProj);
  const remainingCoords = [bestProj, ...coords.slice(bestSeg + 1)];

  let remRoadM = 0;
  for (let i = 1; i < remainingCoords.length; i++) {
    remRoadM += haversineM(remainingCoords[i - 1], remainingCoords[i]);
  }
  const endGapM = goalLngLat ? haversineM(remainingCoords[remainingCoords.length - 1], goalLngLat) : 0;
  const remainingM = remRoadM + endGapM;
  const paceSPerM =
    Number.isFinite(route.durationS) && route.distanceM > 0
      ? route.durationS / route.distanceM
      : 1 / 1.25;

  return {
    walkedCoords: walkedCoords.length >= 2 ? walkedCoords : null,
    remainingCoords: remainingCoords.length >= 2 ? remainingCoords : coords,
    remainingM,
    remainingS: Math.max(30, Math.round(remainingM * paceSPerM)),
    offRoute: false,
  };
}

function buildPeakRouteGeoJson(route, startLngLat, goalLngLat, liveProgress = null) {
  const features = [];
  if (route?.coords?.length >= 2) {
    if (liveProgress?.walkedCoords?.length >= 2) {
      features.push({
        type: 'Feature',
        properties: { kind: 'walked' },
        geometry: { type: 'LineString', coordinates: liveProgress.walkedCoords },
      });
    }
    const remCoords = liveProgress?.remainingCoords?.length >= 2 ? liveProgress.remainingCoords : route.coords;
    features.push({
      type: 'Feature',
      properties: { kind: 'road' },
      geometry: { type: 'LineString', coordinates: remCoords },
    });
    const firstPt = remCoords[0];
    if (startLngLat && haversineM(startLngLat, firstPt) > 45) {
      features.push({
        type: 'Feature',
        properties: { kind: 'approach' },
        geometry: { type: 'LineString', coordinates: [startLngLat, firstPt] },
      });
    }
    const lastPt = remCoords[remCoords.length - 1];
    if (goalLngLat && haversineM(lastPt, goalLngLat) > 45) {
      features.push({
        type: 'Feature',
        properties: { kind: 'approach' },
        geometry: { type: 'LineString', coordinates: [lastPt, goalLngLat] },
      });
    }
  } else if (startLngLat && goalLngLat) {
    features.push({
      type: 'Feature',
      properties: { kind: 'approach' },
      geometry: { type: 'LineString', coordinates: [startLngLat, goalLngLat] },
    });
  }
  return { type: 'FeatureCollection', features };
}

function ensurePeakRouteLayers() {
  const isDarkMap = currentTheme === 'dark' || currentTheme === 'fiord';
  const radiusColor = isDarkMap ? '#f4b400' : '#141914';
  const radiusOpacity = isDarkMap ? 0.65 : 0.45;
  const walkedColor = isDarkMap ? '#4ade80' : '#1f6e43';
  const casingColor = isDarkMap ? '#050705' : '#141914';
  const approachColor = isDarkMap ? '#f4b400' : '#141914';
  try {
    if (!map.getSource?.(PEAK_RADIUS_SOURCE)) {
      map.addSource?.(PEAK_RADIUS_SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
    }
    if (!map.getSource?.(PEAK_ROUTE_SOURCE)) {
      map.addSource?.(PEAK_ROUTE_SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
    }
    if (!map.getLayer?.('bibo-peak-radius-fill')) {
      map.addLayer?.({
        id: 'bibo-peak-radius-fill',
        type: 'fill',
        source: PEAK_RADIUS_SOURCE,
        paint: { 'fill-color': '#f4b400', 'fill-opacity': isDarkMap ? 0.08 : 0.06 },
      });
    }
    if (!map.getLayer?.('bibo-peak-radius-line')) {
      map.addLayer?.({
        id: 'bibo-peak-radius-line',
        type: 'line',
        source: PEAK_RADIUS_SOURCE,
        paint: {
          'line-color': radiusColor,
          'line-width': 2,
          'line-opacity': radiusOpacity,
          'line-dasharray': [3, 3],
        },
      });
    }
    if (!map.getLayer?.('bibo-peak-route-walked')) {
      map.addLayer?.({
        id: 'bibo-peak-route-walked',
        type: 'line',
        source: PEAK_ROUTE_SOURCE,
        filter: ['==', ['get', 'kind'], 'walked'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': walkedColor, 'line-width': 4, 'line-opacity': 0.58 },
      });
    }
    if (!map.getLayer?.('bibo-peak-route-casing')) {
      map.addLayer?.({
        id: 'bibo-peak-route-casing',
        type: 'line',
        source: PEAK_ROUTE_SOURCE,
        filter: ['==', ['get', 'kind'], 'road'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': casingColor, 'line-width': 8 },
      });
    }
    if (!map.getLayer?.('bibo-peak-route-line')) {
      map.addLayer?.({
        id: 'bibo-peak-route-line',
        type: 'line',
        source: PEAK_ROUTE_SOURCE,
        filter: ['==', ['get', 'kind'], 'road'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ff4d1a', 'line-width': 4.5 },
      });
    }
    if (!map.getLayer?.('bibo-peak-route-approach')) {
      map.addLayer?.({
        id: 'bibo-peak-route-approach',
        type: 'line',
        source: PEAK_ROUTE_SOURCE,
        filter: ['==', ['get', 'kind'], 'approach'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': approachColor,
          'line-width': 3.5,
          'line-dasharray': [2.2, 2.2],
        },
      });
    }
  } catch {}
}

function renderPeakRadiusOnMap(centerLngLat, radiusM = PEAK_RADIUS_M) {
  ensurePeakRouteLayers();
  try {
    map.getSource?.(PEAK_RADIUS_SOURCE)?.setData?.(buildPeakRadiusGeoJson(centerLngLat, radiusM));
  } catch {}
}

function renderActiveWalkOnMap(walk, liveLngLat = null) {
  ensurePeakRouteLayers();
  if (!walk) return;
  const startPos = liveLngLat || walk.origin;
  const goalPos = [walk.target.lng, walk.target.lat];
  if (walk.kind === 'peak' && walk.radiusCenter) {
    const radM = Number.isFinite(walk.radiusKm) ? walk.radiusKm * 1000 : PEAK_RADIUS_M;
    renderPeakRadiusOnMap(walk.radiusCenter, radM);
  } else {
    renderPeakRadiusOnMap(null);
  }
  const progress = liveLngLat && walk.route ? computeLiveRouteProgress(walk.route, liveLngLat, goalPos) : null;
  walk.liveProgress = progress;
  try {
    map.getSource?.(PEAK_ROUTE_SOURCE)?.setData?.(buildPeakRouteGeoJson(walk.route, startPos, goalPos, progress));
  } catch {}
}

function renderPartialPeakRouteOnMap(partialCoords) {
  ensurePeakRouteLayers();
  try {
    map.getSource?.(PEAK_ROUTE_SOURCE)?.setData?.({
      type: 'FeatureCollection',
      features:
        Array.isArray(partialCoords) && partialCoords.length >= 2
          ? [{ type: 'Feature', properties: { kind: 'road' }, geometry: { type: 'LineString', coordinates: partialCoords } }]
          : [],
    });
  } catch {}
}

function updatePeakPinCrown(peakKey, peakMeta) {
  // Also refresh bottom pill if this is the local 5 km highest peak!
  if (areaHighestPeak && makePeakKey(areaHighestPeak.lng, areaHighestPeak.lat) === peakKey) {
    renderFindPeakButton();
  }
  if (!peakPinCrownEl || !peakKey || peakKey !== peakMarkerKey) return;
  if (!peakMeta) {
    peakPinCrownEl.textContent = '★ NO ONE CLIMBED YET — BE 1ST!';
    peakPinCrownEl.classList.add('unclaimed');
    peakPinCrownEl.classList.remove('hidden');
    return;
  }
  peakPinCrownEl.classList.remove('unclaimed');
  const kingName = peakMeta.king_player_name || peakMeta.first_player_name || '';
  if (!kingName) {
    peakPinCrownEl.classList.add('hidden');
    return;
  }
  const isMulti = Number(peakMeta.king_count || 1) > 1;
  peakPinCrownEl.textContent = isMulti
    ? `👑 ${kingName} (${peakMeta.king_count}×)`
    : `★ 1ST: ${kingName} · TAKE CROWN`;
  peakPinCrownEl.classList.remove('hidden');
}

function placePeakMarker(peak) {
  if (!peak || !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat)) return;
  const displayName = peak.name || 'Area Peak';
  const eleText = formatElevationM(peak.ele);
  const labelText = eleText ? `${displayName} (${eleText})` : displayName;
  peakMarkerKey = makePeakKey(peak.lng, peak.lat);
  if (!peakMarker) {
    const el = document.createElement('div');
    el.className = 'peak-pin';
    peakPinEl = el;
    const inner = document.createElement('div');
    inner.className = 'point-pin-inner';
    peakPinCrownEl = document.createElement('span');
    peakPinCrownEl.className = 'peak-crown-chip hidden';
    peakPinLabelEl = document.createElement('span');
    peakPinLabelEl.className = 'pin-label';
    const head = document.createElement('div');
    head.className = 'peak-pin-head';
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('d', 'M12 3 2 20h20L12 3Zm0 4.8L16.2 15h-2.9l-1.3-2.2L10.4 15H7.8L12 7.8Z');
    svg.appendChild(path);
    head.appendChild(svg);
    const stem = document.createElement('span');
    stem.className = 'point-pin-stem';
    inner.append(peakPinCrownEl, peakPinLabelEl, head, stem);
    el.appendChild(inner);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (activeWalk?.kind === 'peak') {
        focusPeakSummit(activeWalk.target, { fly: false });
        summitCtrl.openPeakRegister(activeWalk.target);
      }
    });
    peakMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
      .setLngLat([peak.lng, peak.lat])
      .addTo(map);
  } else {
    peakMarker.setLngLat([peak.lng, peak.lat]);
    if (peakPinCrownEl) {
      peakPinCrownEl.classList.add('hidden');
      peakPinCrownEl.textContent = '';
    }
  }
  if (peakPinLabelEl) peakPinLabelEl.textContent = labelText;
  const cachedMeta = summitCtrl.getCachedPeakMeta(peakMarkerKey);
  if (cachedMeta !== undefined) {
    updatePeakPinCrown(peakMarkerKey, cachedMeta);
  }
  summitCtrl.fetchPeakRegister(peakMarkerKey).then((reg) => {
    if (reg) updatePeakPinCrown(peakMarkerKey, reg.peak ?? null);
  });
}

function focusPeakSummit(peak, { fly = false } = {}) {
  if (!peak || !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat)) return;
  clearPointPin({ resetFocus: false });
  closePlayerCard({ resetFocus: false });
  closeShareCard();
  const displayName = peak.name || 'Area Peak';
  const eleText = formatElevationM(peak.ele);
  focusState = {
    type: 'point',
    lng: peak.lng,
    lat: peak.lat,
    label: eleText ? `${displayName} (${eleText})` : displayName,
    sharedBy: null,
    source: 'peak',
  };
  syncFocusVisuals();
  if (fly) map.flyTo({ center: [peak.lng, peak.lat], zoom: 14, speed: 1.5 });
}

function cancelPeakCameraSequence({ finalize = true } = {}) {
  const wasRunning = peakAnimStage !== null || peakAnimRaf !== null || peakAnimTimer !== null;
  peakAnimSeq += 1;
  if (peakAnimRaf !== null) {
    try { cancelAnimationFrame(peakAnimRaf); } catch {}
    peakAnimRaf = null;
  }
  if (peakAnimTimer !== null) {
    clearTimeout(peakAnimTimer);
    peakAnimTimer = null;
  }
  const args = peakAnimActiveArgs;
  peakAnimActiveArgs = null;
  peakAnimStage = null;
  if (wasRunning && finalize && args && activeWalk) {
    if (activeWalk.kind === 'peak') placePeakMarker(activeWalk.target);
    renderActiveWalkOnMap(activeWalk, lastRealGpsLngLat || args.startLngLat);
    renderFindPeakButton();
    syncFocusVisuals();
  }
}

function buildFollowPath(startLngLat, route, target) {
  const raw = [startLngLat];
  if (route?.coords?.length >= 2) {
    for (const pt of route.coords) raw.push(pt);
  }
  raw.push([target.lng, target.lat]);
  const pts = [raw[0]];
  const cumDist = [0];
  let total = 0;
  for (let i = 1; i < raw.length; i++) {
    const prev = pts[pts.length - 1];
    const cur = raw[i];
    if (!Array.isArray(cur) || !Number.isFinite(cur[0]) || !Number.isFinite(cur[1])) continue;
    const d = haversineM(prev, cur);
    if (d < 8 && i < raw.length - 1) continue;
    total += d;
    pts.push(cur);
    cumDist.push(total);
  }
  return { pts, cumDist, totalDist: total };
}

function sampleFollowPath(pathData, targetDist) {
  const { pts, cumDist, totalDist } = pathData;
  if (pts.length <= 1 || totalDist <= 0 || targetDist <= 0) return { pos: pts[0], partial: [pts[0]] };
  if (targetDist >= totalDist) return { pos: pts[pts.length - 1], partial: pts.slice() };
  let lo = 0;
  let hi = cumDist.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumDist[mid] <= targetDist) lo = mid;
    else hi = mid;
  }
  const segLen = Math.max(0.001, cumDist[hi] - cumDist[lo]);
  const frac = Math.max(0, Math.min(1, (targetDist - cumDist[lo]) / segLen));
  const a = pts[lo];
  const b = pts[hi];
  const pos = [a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac];
  const partial = pts.slice(0, lo + 1);
  partial.push(pos);
  return { pos, partial };
}

function fitMapToCoords(coords, { pitch = 0, bearing = 0, duration = 750 } = {}) {
  if (!Array.isArray(coords) || coords.length < 2 || typeof map.fitBounds !== 'function') return;
  let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const pt of coords) {
    if (!Array.isArray(pt) || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    if (pt[0] < minLng) minLng = pt[0];
    if (pt[0] > maxLng) maxLng = pt[0];
    if (pt[1] < minLat) minLat = pt[1];
    if (pt[1] > maxLat) maxLat = pt[1];
  }
  if (!Number.isFinite(minLng)) return;
  try {
    map.fitBounds([[minLng, minLat], [maxLng, maxLat]], {
      padding: { top: 84, right: 64, bottom: 164, left: 64 },
      maxZoom: 15.2,
      pitch,
      bearing,
      duration,
      essential: true,
    });
  } catch {}
}

function computeBearingDeg(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const dLng = toRad(b[0] - a[0]);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function computePathStartBearing(startLngLat, route, target) {
  if (!Array.isArray(startLngLat) || !target) return 0;
  const pts = [startLngLat];
  if (Array.isArray(route?.coords) && route.coords.length >= 2) {
    for (const pt of route.coords) pts.push(pt);
  }
  pts.push([target.lng, target.lat]);

  let lookAhead = pts[pts.length - 1];
  for (let i = 1; i < pts.length; i++) {
    const pt = pts[i];
    if (!Array.isArray(pt) || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    const d = haversineM(startLngLat, pt);
    if (d >= 25) {
      lookAhead = pt;
      break;
    }
    if (d >= 6) lookAhead = pt;
  }
  if (!Array.isArray(lookAhead) || haversineM(startLngLat, lookAhead) < 2) return 0;
  return computeBearingDeg(startLngLat, lookAhead);
}

// Trail Start Banner ("LET'S START!" + live front-of-phone alignment toward the path)
const trailStartBanner = document.getElementById('trail-start-banner');
const trailStartTitle = document.getElementById('trail-start-title');
const trailStartCue = document.getElementById('trail-start-cue');
const trailStartMeta = document.getElementById('trail-start-meta');
const trailStartArrow = document.getElementById('trail-start-arrow');
const trailStartGoBtn = document.getElementById('btn-trail-start-go');
let trailStartTargetBearing = null;
let trailStartHideTimer = null;
let trailStartAlignedNotified = false;

function hideTrailStartBanner() {
  clearTimeout(trailStartHideTimer);
  trailStartHideTimer = null;
  trailStartTargetBearing = null;
  trailStartAlignedNotified = false;
  if (!trailStartBanner) return;
  trailStartBanner.classList.remove('is-aligned');
  closeAnimatedSurface(trailStartBanner, { durVar: '--toast-close', fallbackMs: 250 });
}

function updateTrailStartGuidance() {
  if (trailStartTargetBearing === null || !trailStartBanner?.classList.contains('is-open')) return;
  if (!Number.isFinite(lastHeadingDeg)) return;
  const diff = ((trailStartTargetBearing - lastHeadingDeg + 540) % 360) - 180;
  const absDiff = Math.abs(diff);
  if (trailStartArrow) {
    // Visual cue: rotates phone slightly opposite to diff so turning phone aligns arrow straight up to the path
    const clamped = Math.max(-75, Math.min(75, -diff));
    trailStartArrow.style.transform = `rotate(${clamped.toFixed(1)}deg)`;
  }
  if (absDiff <= 22) {
    trailStartBanner.classList.add('is-aligned');
    if (trailStartTitle) trailStartTitle.textContent = "LET'S START! ✓";
    if (trailStartCue) trailStartCue.textContent = 'Phone aligned with the path — walk straight ↑';
    if (!trailStartAlignedNotified) {
      trailStartAlignedNotified = true;
      try { navigator.vibrate?.(25); } catch {}
      clearTimeout(trailStartHideTimer);
      trailStartHideTimer = setTimeout(hideTrailStartBanner, 2600);
    }
  } else {
    trailStartBanner.classList.remove('is-aligned');
    if (trailStartTitle) trailStartTitle.textContent = "LET'S START!";
    if (trailStartCue) {
      trailStartCue.textContent =
        diff > 0
          ? 'Point front of phone right ↻ toward the path'
          : 'Point front of phone left ↺ toward the path';
    }
  }
}

function showTrailStartBanner(pathBearing, peak, route) {
  if (!trailStartBanner) return;
  clearTimeout(trailStartHideTimer);
  trailStartTargetBearing = pathBearing;
  trailStartAlignedNotified = false;
  trailStartBanner.classList.remove('is-aligned');
  if (trailStartArrow) trailStartArrow.style.transform = 'rotate(0deg)';
  const pkKey = peak ? makePeakKey(peak.lng, peak.lat) : '';
  const cachedMeta = pkKey ? summitCtrl.getCachedPeakMeta(pkKey) : undefined;
  const isUnclaimed = cachedMeta === null;
  if (trailStartTitle) {
    trailStartTitle.textContent = isUnclaimed ? "LET'S START — BE 1ST!" : "LET'S START!";
  }
  if (trailStartCue) trailStartCue.textContent = 'Point front of phone toward the path ↑';
  if (trailStartMeta && peak) {
    const parts = [];
    if (isUnclaimed) {
      parts.push(`★ No one climbed ${peak.name || 'this peak'} yet`);
    } else if (cachedMeta?.king_player_name) {
      parts.push(`👑 ${cachedMeta.king_player_name} (${cachedMeta.king_count || 1}×)`);
      parts.push(peak.name || 'Area Peak');
    } else {
      parts.push(peak.name || 'Area Peak');
      const ele = formatElevationM(peak.ele);
      if (ele) parts.push(ele);
    }
    if (Number.isFinite(route?.distanceM)) parts.push(formatPeakDistance(route.distanceM));
    if (Number.isFinite(route?.durationS) && route.durationS > 0) {
      parts.push(`~${Math.max(1, Math.round(route.durationS / 60))} min`);
    }
    trailStartMeta.textContent = parts.join(' · ');
  }
  openAnimatedSurface(trailStartBanner);
  updateTrailStartGuidance();
  try { navigator.vibrate?.(35); } catch {}
  trailStartHideTimer = setTimeout(hideTrailStartBanner, 9500);
}

trailStartGoBtn?.addEventListener('click', () => {
  requestCompassPermissionIfNeeded();
  hideTrailStartBanner();
});

function runPeakCameraSequence(startLngLat, peak, route, { toastMsg = '' } = {}) {
  cancelPeakCameraSequence({ finalize: false });
  hideTrailStartBanner();
  const mySeq = ++peakAnimSeq;
  peakAnimActiveArgs = { startLngLat, peak, route };

  const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const canAnimate = typeof requestAnimationFrame === 'function' && typeof map.jumpTo === 'function';
  const glidePitch = reducedMotion ? 0 : 30;
  const startPitch = reducedMotion ? 0 : 48;

  const returnToUserFacingPath = () => {
    if (mySeq !== peakAnimSeq || !activeWalk) return;
    peakAnimStage = 'return';
    const liveStart = lastRealGpsLngLat || startLngLat;
    const pathBearing = computePathStartBearing(liveStart, route, peak);
    const targetBearing = Number.isFinite(smoothedHeadingDeg) ? smoothedHeadingDeg : pathBearing;
    placePeakMarker(peak);
    renderActiveWalkOnMap(activeWalk, liveStart);
    focusState = { type: 'self' };
    renderFindPeakButton();
    syncFocusVisuals();

    const yOffset = getWalkForwardOffsetY();
    const returnDurationMs = reducedMotion ? 450 : 1200;
    try {
      map.flyTo({
        center: liveStart,
        zoom: 17.2,
        pitch: startPitch,
        bearing: targetBearing,
        offset: [0, yOffset],
        duration: returnDurationMs,
        essential: true,
      });
    } catch {}

    peakAnimTimer = setTimeout(() => {
      peakAnimTimer = null;
      if (mySeq !== peakAnimSeq || !activeWalk) return;
      peakAnimStage = null;
      peakAnimActiveArgs = null;
      setCompassFollowMode(true);
      renderFindPeakButton();
      syncFocusVisuals();
      showTrailStartBanner(pathBearing, peak, route);
    }, returnDurationMs + 80);
  };

  if (!canAnimate) {
    returnToUserFacingPath();
    return;
  }

  peakAnimStage = 'user';
  if (!userMarker && canSpawnBibo()) placeUserPin(startLngLat[0], startLngLat[1]);
  if (peakMarker) {
    peakMarker.remove();
    peakMarker = null;
    peakPinEl = null;
    peakPinLabelEl = null;
    peakPinCrownEl = null;
    peakMarkerKey = '';
  }
  if (activeWalk?.radiusCenter) {
    renderPeakRadiusOnMap(activeWalk.radiusCenter, (activeWalk.radiusKm || PEAK_RADIUS_KM) * 1000);
  } else {
    renderPeakRadiusOnMap(null);
  }
  renderPartialPeakRouteOnMap([]);
  renderFindPeakButton();
  map.flyTo({ center: startLngLat, zoom: 16, pitch: glidePitch, bearing: 0, duration: 800, essential: true });

  const pathData = buildFollowPath(startLngLat, route, peak);
  const followDurationMs = Math.max(2200, Math.min(3400, 1600 + pathData.totalDist * 0.32));
  const travelZoom = pathData.totalDist <= 2500 ? 15.6 : pathData.totalDist <= 5500 ? 15.1 : 14.6;

  peakAnimTimer = setTimeout(() => {
    peakAnimTimer = null;
    if (mySeq !== peakAnimSeq) return;
    peakAnimStage = 'follow';
    renderFindPeakButton();
    const getNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
    let startTs = null;
    let lastDrawTs = -Infinity;

    const step = (nowArg) => {
      peakAnimRaf = null;
      if (mySeq !== peakAnimSeq) return;
      const now = Number.isFinite(nowArg) ? nowArg : getNow();
      if (startTs === null) startTs = now;
      const t = Math.max(0, Math.min(1, (now - startTs) / followDurationMs));
      const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const { pos, partial } = sampleFollowPath(pathData, pathData.totalDist * eased);
      if (now - lastDrawTs >= 32 || t >= 1) {
        lastDrawTs = now;
        renderPartialPeakRouteOnMap(partial);
      }
      try {
        map.jumpTo({ center: pos, zoom: travelZoom, pitch: glidePitch, bearing: 0 });
      } catch {}

      if (t < 1) {
        peakAnimRaf = requestAnimationFrame(step);
        return;
      }

      renderActiveWalkOnMap(activeWalk, lastRealGpsLngLat || startLngLat);
      placePeakMarker(peak);
      focusPeakSummit(peak, { fly: false });
      peakAnimTimer = setTimeout(() => {
        peakAnimTimer = null;
        returnToUserFacingPath();
      }, 550);
    };

    peakAnimRaf = requestAnimationFrame(step);
  }, 850);
}

function clearPeakRoute() {
  cancelPeakCameraSequence({ finalize: false });
  hideTrailStartBanner();
  routeSeq += 1;
  activeWalk = null;
  if (peakMarker) {
    peakMarker.remove();
    peakMarker = null;
    peakPinEl = null;
    peakPinLabelEl = null;
    peakPinCrownEl = null;
    peakMarkerKey = '';
  }
  try {
    map.getSource?.(PEAK_ROUTE_SOURCE)?.setData?.({ type: 'FeatureCollection', features: [] });
    map.getSource?.(PEAK_RADIUS_SOURCE)?.setData?.({ type: 'FeatureCollection', features: [] });
  } catch {}
  if (focusState.type === 'point' && focusState.source === 'peak') {
    focusState = { type: 'self' };
  }
  syncFocusVisuals();
}

function renderFindPeakButton() {
  if (!findPeakBtn) return;
  const walkActive = Boolean(activeWalk);
  const shownPeak = activeWalk?.kind === 'peak' ? activeWalk.target : areaHighestPeak;
  const isSummitedWalk = Boolean(activeWalk?.kind === 'peak' && activeWalk.summited);

  findPeakBtn.classList.toggle('active', walkActive && !isSummitedWalk);
  findPeakBtn.classList.toggle('summited', isSummitedWalk);
  findPeakBtn.classList.remove('unclaimed-fomo');
  findPeakBtn.dataset.busy = findPeakBusy ? '1' : '0';
  if (clearPeakRouteBtn) clearPeakRouteBtn.classList.toggle('hidden', !walkActive);

  if (peakAnimStage === 'user' || peakAnimStage === 'follow' || peakAnimStage === 'return') {
    const stageText =
      peakAnimStage === 'user'
        ? 'YOUR SPOT...'
        : peakAnimStage === 'return'
          ? 'ALIGNING TRAIL...'
          : 'FOLLOWING TRAIL...';
    setShimmerText(findPeakTitle, stageText, true);
    if (findPeakSub && shownPeak) {
      const pkMeta = summitCtrl.getCachedPeakMeta(makePeakKey(shownPeak.lng, shownPeak.lat));
      findPeakSub.textContent =
        pkMeta === null
          ? `★ UNCLAIMED — BE 1ST! · ${formatElevationM(shownPeak.ele)}`
          : `${shownPeak.name || 'Area Peak'} · ${formatElevationM(shownPeak.ele)}`;
    }
    return;
  }

  if (findPeakBusy) {
    setShimmerText(findPeakTitle, 'ROUTING...', true);
    if (findPeakSub) {
      findPeakSub.textContent = activeWalk?.target?.name || shownPeak?.name || 'SCANNING AREA...';
    }
    return;
  }

  if (isSummitedWalk) {
    setShimmerText(findPeakTitle, `SUMMITTED ✓ · ${activeWalk.target.name || 'Peak'}`, false);
    if (findPeakSub) findPeakSub.textContent = 'TAP FOR NEXT PEAK / WALK BACK';
    return;
  }

  if (walkActive) {
    const t = activeWalk.target;
    const prog = activeWalk.liveProgress;
    const remM = prog ? prog.remainingM : activeWalk.route?.distanceM;
    const remS = prog ? prog.remainingS : activeWalk.route?.durationS;
    const distStr = Number.isFinite(remM) ? formatPeakDistance(remM) : '';
    const etaMin = Number.isFinite(remS) && remS > 0 ? Math.max(1, Math.round(remS / 60)) : null;

    if (activeWalk.kind === 'peak') {
      const eleText = formatElevationM(t.ele);
      setShimmerText(findPeakTitle, eleText ? `${t.name || 'Area Peak'} · ${eleText}` : (t.name || 'Area Peak'), false);
    } else {
      setShimmerText(findPeakTitle, `WALK → ${t.name || 'Pin'}`, false);
    }
    if (findPeakSub) {
      const label = prog && !prog.offRoute ? 'LEFT' : 'WALK';
      findPeakSub.textContent = distStr
        ? etaMin
          ? `${distStr} ${label} · ~${etaMin} MIN`
          : `${distStr} ${label}`
        : 'ACTIVE ROUTE';
    }
    return;
  }

  if (!shownPeak) {
    setShimmerText(findPeakTitle, 'FIND PEAK', false);
    if (findPeakSub) findPeakSub.textContent = 'HIGHEST IN 5 KM';
    return;
  }

  const displayName = shownPeak.name || 'Area Peak';
  const eleText = formatElevationM(shownPeak.ele);
  const refLngLat = lastRealGpsLngLat || (hasRealGps ? myLngLat : null);
  const distM = refLngLat ? haversineM(refLngLat, [shownPeak.lng, shownPeak.lat]) : shownPeak.distM;
  const distText = formatPeakDistance(distM);
  const pkKey = makePeakKey(shownPeak.lng, shownPeak.lat);
  const alreadyConquered = summitCtrl.hasClaimedPeakToday(pkKey);
  if (alreadyConquered && Number.isFinite(distM) && distM <= 120) {
    setShimmerText(findPeakTitle, 'NEXT HIGHER →', false);
    if (findPeakSub) findPeakSub.textContent = `${displayName} CONQUERED ✓`;
    return;
  }
  const cachedMeta = summitCtrl.getCachedPeakMeta(pkKey);
  const isUnclaimed = cachedMeta === null && !alreadyConquered;
  findPeakBtn.classList.toggle('unclaimed-fomo', isUnclaimed);
  setShimmerText(findPeakTitle, isUnclaimed ? 'BE 1ST TO CLIMB' : 'FIND PEAK', false);
  if (findPeakSub) {
    if (isUnclaimed) {
      findPeakSub.textContent = distText
        ? `★ UNCLAIMED · ${displayName} (${distText})`
        : `★ UNCLAIMED · ${displayName} · ${eleText}`;
    } else {
      findPeakSub.textContent = distText
        ? `${displayName} · ${eleText} (${distText})`
        : `${displayName} · ${eleText}`;
    }
  }
}

// Speculative background route prefetch for 0 ms instant FIND PEAK tap
let prefetchedRouteState = null;
function makePrefetchPeakKey(peak) {
  return peak ? `${Number(peak.lng).toFixed(4)},${Number(peak.lat).toFixed(4)}` : '';
}
function prefetchRouteForPeak(originLngLat, peak) {
  if (!originLngLat || !peak) return;
  const peakKey = makePrefetchPeakKey(peak);
  if (
    prefetchedRouteState &&
    prefetchedRouteState.peakKey === peakKey &&
    haversineM(originLngLat, prefetchedRouteState.origin) <= 180 &&
    (prefetchedRouteState.route || prefetchedRouteState.promise)
  ) {
    return;
  }
  const origin = [originLngLat[0], originLngLat[1]];
  const entry = { origin, peakKey, route: null, promise: null };
  entry.promise = findClosestRouteOffThread(origin, [peak.lng, peak.lat])
    .then((r) => { entry.route = r || null; return r || null; })
    .catch(() => null)
    .finally(() => { entry.promise = null; });
  prefetchedRouteState = entry;
}

async function refreshAreaHighestPeak(lng, lat, { force = false } = {}) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return areaHighestPeak;
  // Update live walk telemetry, route progress & verified summit check-in on every GPS fix!
  if (activeWalk && !peakAnimStage) {
    if (Array.isArray(activeWalk.lastTrackLngLat)) {
      const stepM = haversineM(activeWalk.lastTrackLngLat, [lng, lat]);
      if (stepM >= 5 && stepM <= 140) {
        activeWalk.trackedDistM = (activeWalk.trackedDistM || 0) + stepM;
        activeWalk.lastTrackLngLat = [lng, lat];
        if (activeWalk.trackedDistM >= 25 && trailStartTargetBearing !== null) {
          hideTrailStartBanner();
        }
      } else if (stepM > 140) {
        activeWalk.lastTrackLngLat = [lng, lat];
      }
    } else {
      activeWalk.lastTrackLngLat = [lng, lat];
    }
    renderActiveWalkOnMap(activeWalk, [lng, lat]);
    renderFindPeakButton();
    if (
      activeWalk.kind === 'peak' &&
      !activeWalk.summited &&
      lastGpsAccuracy <= 80 &&
      haversineM([lng, lat], [activeWalk.target.lng, activeWalk.target.lat]) <= 45
    ) {
      activeWalk.summited = true;
      if (peakPinEl) {
        peakPinEl.classList.remove('summited-burst');
        void peakPinEl.offsetWidth;
        peakPinEl.classList.add('summited-burst');
      }
      renderFindPeakButton();
      summitCtrl.claimSummit(activeWalk.target, { walk: activeWalk, manual: false });
    }
  }
  const stillInRadius = Boolean(
    areaHighestPeak && haversineM([lng, lat], [areaHighestPeak.lng, areaHighestPeak.lat]) <= PEAK_RADIUS_M
  );
  if (!force && stillInRadius && lastPeakQueryLngLat && haversineM(lastPeakQueryLngLat, [lng, lat]) < 1000) {
    renderFindPeakButton();
    return areaHighestPeak;
  }
  lastPeakQueryLngLat = [lng, lat];
  const seq = ++peakQuerySeq;
  try {
    const peak = await findHighestPeakOffThread(lng, lat, {
      radiusKm: PEAK_RADIUS_KM,
      fallbackRadiusKm: PEAK_RADIUS_KM,
    });
    if (seq !== peakQuerySeq) return areaHighestPeak;
    areaHighestPeak =
      peak && haversineM([lng, lat], [peak.lng, peak.lat]) <= PEAK_RADIUS_M ? peak : null;
    renderFindPeakButton();
    syncFocusVisuals();
    if (areaHighestPeak) {
      summitCtrl.fetchPeakRegister(makePeakKey(areaHighestPeak.lng, areaHighestPeak.lat));
      if (!activeWalk) prefetchRouteForPeak([lng, lat], areaHighestPeak);
    }
    if (pendingFindPeakAction) {
      pendingFindPeakAction = false;
      if (areaHighestPeak) activateFindPeakAndRoute();
      else showToast('No peak found within 5 km');
    }
    return areaHighestPeak;
  } catch {
    return null;
  }
}

// 1-Tap Walk-Anywhere: routes from live GPS to ANY dropped pin or online friend!
async function startWalkToTarget(target) {
  if (!target || !Number.isFinite(target.lng) || !Number.isFinite(target.lat)) return;
  if (findPeakBusy) return;
  if (socialCtrl.isPanelOpen()) socialCtrl.closePanel();
  closeSearchPanel();

  const refLngLat = lastRealGpsLngLat || (hasRealGps ? myLngLat : null);
  if (!refLngLat) {
    showToast('Enable GPS to walk here');
    locateUser({ fly: false, announce: true });
    return;
  }

  cancelPeakCameraSequence({ finalize: false });
  if (peakMarker) {
    peakMarker.remove();
    peakMarker = null;
    peakPinEl = null;
    peakPinLabelEl = null;
    peakPinCrownEl = null;
    peakMarkerKey = '';
  }

  findPeakBusy = true;
  activeWalk = {
    kind: target.kind || 'point',
    target,
    route: null,
    origin: [refLngLat[0], refLngLat[1]],
    startedAt: Date.now(),
    trackedDistM: 0,
    lastTrackLngLat: [refLngLat[0], refLngLat[1]],
    summited: false,
    liveProgress: null,
  };
  renderFindPeakButton();

  const seq = ++routeSeq;
  try {
    const route = await findClosestRouteOffThread(refLngLat, [target.lng, target.lat]);
    if (seq !== routeSeq) return;

    activeWalk = {
      ...activeWalk,
      route,
    };
    renderActiveWalkOnMap(activeWalk, refLngLat);
    fitMapToCoords([refLngLat, ...(route?.coords || []), [target.lng, target.lat]], { duration: 900 });

    const etaMin =
      Number.isFinite(route?.durationS) && route.durationS > 0
        ? Math.max(1, Math.round(route.durationS / 60))
        : null;
    if (route?.coords?.length >= 2) {
      showToast(
        etaMin
          ? `Walk to ${target.name}: ${formatPeakDistance(route.distanceM)} (~${etaMin} min)`
          : `Walk to ${target.name}: ${formatPeakDistance(route.distanceM)}`
      );
    } else {
      showToast(`Direct line to ${target.name} (${formatPeakDistance(haversineM(refLngLat, [target.lng, target.lat]))})`);
    }
  } finally {
    findPeakBusy = false;
    renderFindPeakButton();
    syncFocusVisuals();
  }
}

// Scout highest 5 km peak around ANY searched/tapped spot!
async function scoutPeakAroundPoint(lng, lat, label = 'Point') {
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || findPeakBusy) return;
  closeSearchPanel();
  findPeakBusy = true;
  renderFindPeakButton();
  const seq = ++routeSeq;
  try {
    const peak = await findHighestPeakOffThread(lng, lat, {
      radiusKm: PEAK_RADIUS_KM,
      fallbackRadiusKm: PEAK_RADIUS_KM,
    });
    if (seq !== routeSeq) return;
    if (!peak) {
      showToast(`No peak within 5 km of ${label}`);
      return;
    }
    const route = await findClosestRouteOffThread([lng, lat], [peak.lng, peak.lat]);
    if (seq !== routeSeq) return;

    activeWalk = {
      kind: 'peak',
      target: peak,
      route,
      origin: [lng, lat],
      radiusCenter: [lng, lat],
      radiusKm: PEAK_RADIUS_KM,
      startedAt: Date.now(),
      trackedDistM: 0,
      lastTrackLngLat: lastRealGpsLngLat ? [lastRealGpsLngLat[0], lastRealGpsLngLat[1]] : null,
      summited: false,
      liveProgress: null,
    };
    placePeakMarker(peak);
    renderActiveWalkOnMap(activeWalk, null);
    fitMapToCoords([[lng, lat], ...(route?.coords || []), [peak.lng, peak.lat]], { duration: 900 });
    const ele = formatElevationM(peak.ele);
    const eta = route?.durationS ? ` (~${Math.max(1, Math.round(route.durationS / 60))} min)` : '';
    showToast(`${peak.name || 'Area Peak'} (${ele})${route ? ` · ${formatPeakDistance(route.distanceM)} walk${eta}` : ''}`);
  } finally {
    findPeakBusy = false;
    renderFindPeakButton();
    syncFocusVisuals();
  }
}

// Route directly to any specific peak (from Register, Passport, or Summit Flare)
async function startWalkToPeakTarget(peak) {
  if (!peak || !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat) || findPeakBusy) return;
  closeOtherOverlays();
  const refLngLat = lastRealGpsLngLat || (hasRealGps ? myLngLat : null);
  if (!refLngLat) {
    showToast('Enable GPS to hike to this peak');
    locateUser({ fly: false, announce: true });
    return;
  }
  cancelPeakCameraSequence({ finalize: false });
  findPeakBusy = true;
  renderFindPeakButton();
  const seq = ++routeSeq;
  try {
    const distM = haversineM(refLngLat, [peak.lng, peak.lat]);
    const route = distM <= 18000 ? await findClosestRouteOffThread(refLngLat, [peak.lng, peak.lat]) : null;
    if (seq !== routeSeq) return;
    activeWalk = {
      kind: 'peak',
      target: peak,
      route,
      origin: [refLngLat[0], refLngLat[1]],
      radiusCenter: null,
      radiusKm: null,
      startedAt: Date.now(),
      trackedDistM: 0,
      lastTrackLngLat: [refLngLat[0], refLngLat[1]],
      summited: false,
      liveProgress: null,
    };
    const eleText = formatElevationM(peak.ele);
    const toastMsg = route?.coords?.length >= 2
      ? `${peak.name || 'Peak'}${eleText ? ` (${eleText})` : ''} · ${formatPeakDistance(route.distanceM)} walk`
      : `${peak.name || 'Peak'}${eleText ? ` (${eleText})` : ''} · ${formatPeakDistance(distM)} away`;
    findPeakBusy = false;
    runPeakCameraSequence(refLngLat, peak, route, { toastMsg });
  } finally {
    findPeakBusy = false;
    renderFindPeakButton();
    syncFocusVisuals();
  }
}

// Escalating "Next Higher Peak" (10 -> 25 -> 50 km) or Local Runner-Up Peak (#2/#3 in 5 km)
async function activateNextPeakQuest(mode = 'higher', currentPeak = null, excludePeaks = []) {
  if (findPeakBusy) return;
  closeOtherOverlays();
  const refLngLat = lastRealGpsLngLat || (hasRealGps ? myLngLat : null);
  if (!refLngLat) {
    showToast('Enable GPS to find the next peak');
    locateUser({ fly: false, announce: true });
    return;
  }
  cancelPeakCameraSequence({ finalize: false });
  findPeakBusy = true;
  if (findPeakTitle) {
    setShimmerText(findPeakTitle, mode === 'runner_up' ? 'NEXT 5 KM...' : 'SCANNING 10–50 KM...', true);
  }
  if (findPeakSub) {
    findPeakSub.textContent = mode === 'runner_up' ? 'FINDING RUNNER-UP PEAK' : 'HUNTING TALLER SUMMIT';
  }
  const seq = ++routeSeq;
  try {
    const nextPeak = await findNextPeakOffThread(refLngLat[0], refLngLat[1], {
      mode,
      currentPeak,
      excludePeaks,
      radiiKm: mode === 'runner_up' ? [5] : [10, 25, 50],
    });
    if (seq !== routeSeq) return;
    if (!nextPeak) {
      showToast(
        mode === 'runner_up'
          ? 'All distinct peaks within 5 km conquered!'
          : '🏆 You conquered the highest peak within 50 km!',
        4200
      );
      return;
    }
    const airDistM = haversineM(refLngLat, [nextPeak.lng, nextPeak.lat]);
    const route = airDistM <= 18000 ? await findClosestRouteOffThread(refLngLat, [nextPeak.lng, nextPeak.lat]) : null;
    if (seq !== routeSeq) return;

    activeWalk = {
      kind: 'peak',
      target: nextPeak,
      route,
      origin: [refLngLat[0], refLngLat[1]],
      radiusCenter: [refLngLat[0], refLngLat[1]],
      radiusKm: nextPeak.searchRadiusKm || (mode === 'runner_up' ? 5 : 10),
      startedAt: Date.now(),
      trackedDistM: 0,
      lastTrackLngLat: [refLngLat[0], refLngLat[1]],
      summited: false,
      liveProgress: null,
    };
    const displayName = nextPeak.name || 'Area Peak';
    const eleText = formatElevationM(nextPeak.ele);
    const tierTag = mode === 'runner_up' ? 'Next in 5 km' : `${nextPeak.searchRadiusKm || 10} km tier`;
    const toastMsg = route?.coords?.length >= 2
      ? `${tierTag}: ${displayName} (${eleText}) · ${formatPeakDistance(route.distanceM)} walk`
      : `${tierTag}: ${displayName} (${eleText}) · ${formatPeakDistance(airDistM)} away`;

    findPeakBusy = false;
    runPeakCameraSequence(refLngLat, nextPeak, route, { toastMsg });
  } finally {
    findPeakBusy = false;
    renderFindPeakButton();
    syncFocusVisuals();
  }
}

async function activateFindPeakAndRoute() {
  if (findPeakBusy) return;
  closeOtherOverlays();

  // If user already summited the active peak, open the Summit Card for Next Higher / Walk Back!
  if (activeWalk?.kind === 'peak' && activeWalk.summited) {
    summitCtrl.claimSummit(activeWalk.target, { walk: activeWalk, manual: true });
    return;
  }

  // If currently walking a non-peak route (pin/friend), tapping the pill re-fits the active route!
  if (activeWalk && activeWalk.kind !== 'peak') {
    const start = lastRealGpsLngLat || activeWalk.origin;
    fitMapToCoords([start, ...(activeWalk.route?.coords || []), [activeWalk.target.lng, activeWalk.target.lat]], { duration: 750 });
    return;
  }

  const refLngLat = lastRealGpsLngLat || (hasRealGps ? myLngLat : null);
  if (!refLngLat) {
    pendingFindPeakAction = true;
    showToast('Locating GPS to find highest peak...');
    locateUser({ fly: false, announce: true });
    return;
  }

  // If standing right on the 5 km highest peak already:
  // - If unclaimed today -> claim it immediately!
  // - If already claimed today -> seamlessly escalate to Next Higher Peak (10 -> 25 -> 50 km)!
  if (areaHighestPeak) {
    const distToAreaPeak = haversineM(refLngLat, [areaHighestPeak.lng, areaHighestPeak.lat]);
    const alreadyToday = summitCtrl.hasClaimedPeakToday(makePeakKey(areaHighestPeak.lng, areaHighestPeak.lat));
    if (distToAreaPeak <= 60 && !alreadyToday && lastGpsAccuracy <= 100) {
      summitCtrl.claimSummit(areaHighestPeak, { walk: activeWalk, manual: true });
      return;
    }
    if (distToAreaPeak <= 120 && alreadyToday) {
      activateNextPeakQuest('higher', areaHighestPeak, summitCtrl.getUniqueConqueredPeaks());
      return;
    }
  }

  // Replay sequence if peak & route already active and user hasn't moved >150m
  if (
    activeWalk?.kind === 'peak' &&
    activeWalk.route &&
    haversineM(refLngLat, activeWalk.origin) <= 150 &&
    haversineM(refLngLat, [activeWalk.target.lng, activeWalk.target.lat]) <= PEAK_RADIUS_M
  ) {
    const pk = activeWalk.target;
    const displayName = pk.name || 'Area Peak';
    const eleText = formatElevationM(pk.ele);
    const routeDist = formatPeakDistance(activeWalk.route.distanceM);
    const etaMin = activeWalk.route.durationS > 0 ? Math.max(1, Math.round(activeWalk.route.durationS / 60)) : null;
    runPeakCameraSequence(refLngLat, pk, activeWalk.route, {
      toastMsg: etaMin
        ? `${displayName} (${eleText}) · ${routeDist} walk (~${etaMin} min)`
        : `${displayName} (${eleText}) · ${routeDist} walk`,
    });
    return;
  }

  findPeakBusy = true;
  renderFindPeakButton();
  try {
    if (!userMarker && verifyInFlight) {
      await Promise.race([verifyInFlight.catch(() => false), new Promise((r) => setTimeout(r, 2200))]);
    }
    if (!userMarker && canSpawnBibo()) placeUserPin(refLngLat[0], refLngLat[1]);

    let peak =
      areaHighestPeak && haversineM(refLngLat, [areaHighestPeak.lng, areaHighestPeak.lat]) <= PEAK_RADIUS_M
        ? areaHighestPeak
        : null;
    if (!peak) {
      peak = await refreshAreaHighestPeak(refLngLat[0], refLngLat[1], { force: true });
    }
    if (!peak) {
      showToast('No peak found within 5 km');
      return;
    }

    const displayName = peak.name || 'Area Peak';
    const eleText = formatElevationM(peak.ele);
    const airDistText = formatPeakDistance(haversineM(refLngLat, [peak.lng, peak.lat]));
    const seq = ++routeSeq;

    const pKey = makePrefetchPeakKey(peak);
    const canReusePrefetch =
      prefetchedRouteState &&
      prefetchedRouteState.peakKey === pKey &&
      haversineM(refLngLat, prefetchedRouteState.origin) <= 180;

    let route = null;
    if (canReusePrefetch && prefetchedRouteState.route) {
      route = prefetchedRouteState.route;
    } else {
      renderFindPeakButton();
      route =
        canReusePrefetch && prefetchedRouteState.promise
          ? await prefetchedRouteState.promise
          : await findClosestRouteOffThread(refLngLat, [peak.lng, peak.lat]);
    }
    if (seq !== routeSeq) return;

    activeWalk = {
      kind: 'peak',
      target: peak,
      route,
      origin: [refLngLat[0], refLngLat[1]],
      radiusCenter: [refLngLat[0], refLngLat[1]],
      radiusKm: PEAK_RADIUS_KM,
      startedAt: Date.now(),
      trackedDistM: 0,
      lastTrackLngLat: [refLngLat[0], refLngLat[1]],
      summited: false,
      liveProgress: null,
    };

    const routeEtaMin =
      Number.isFinite(route?.durationS) && route.durationS > 0
        ? Math.max(1, Math.round(route.durationS / 60))
        : null;
    const toastMsg = route?.coords?.length >= 2
      ? routeEtaMin
        ? `${displayName} (${eleText}) · ${formatPeakDistance(route.distanceM)} walk (~${routeEtaMin} min)`
        : `${displayName} (${eleText}) · ${airDistText} away · ${formatPeakDistance(route.distanceM)} walk`
      : `${displayName} · ${eleText} (${airDistText} away)`;

    findPeakBusy = false;
    runPeakCameraSequence(refLngLat, peak, route, { toastMsg });
  } finally {
    findPeakBusy = false;
    renderFindPeakButton();
    syncFocusVisuals();
  }
}

map.on('dragstart', (e) => {
  if (e?.originalEvent) {
    cancelPeakCameraSequence({ finalize: true });
    compassCentered = false;
    if (compassFollowMode) setCompassFollowMode(false);
  }
});
map.on('rotatestart', (e) => {
  if (e?.originalEvent && compassFollowMode) {
    setCompassFollowMode(false);
  }
});
map.on('zoomstart', (e) => {
  if (e?.originalEvent) {
    userZooming = true;
    stopCompassRaf();
    cancelPeakCameraSequence({ finalize: true });
  }
});
map.on('zoomend', () => {
  if (userZooming) {
    userZooming = false;
    if (compassFollowMode) scheduleCompassCameraSync({ force: true });
  }
});
map.on('pitchstart', (e) => { if (e?.originalEvent) cancelPeakCameraSequence({ finalize: true }); });

findPeakBtn?.addEventListener('click', () => {
  requestCompassPermissionIfNeeded();
  activateFindPeakAndRoute();
});
clearPeakRouteBtn?.addEventListener('click', () => {
  clearPeakRoute();
  showToast('Route cleared');
});

// Point action bar buttons (WALK HERE / PEAK HERE / CLEAR)
pointWalkBtn?.addEventListener('click', () => {
  if (focusState.type === 'point' && Number.isFinite(focusState.lng) && Number.isFinite(focusState.lat)) {
    startWalkToTarget({
      kind: 'point',
      name: focusState.label || 'Pinned Point',
      lng: focusState.lng,
      lat: focusState.lat,
    });
  }
});
pointPeakBtn?.addEventListener('click', () => {
  if (focusState.type === 'point' && Number.isFinite(focusState.lng) && Number.isFinite(focusState.lat)) {
    scoutPeakAroundPoint(focusState.lng, focusState.lat, focusState.label || 'Point');
  }
});
pointClearBtn?.addEventListener('click', () => {
  clearPointPin({ resetFocus: true });
  showToast('Pin cleared');
});

// ---------------- Compact Place & Peak Search (Nominatim) ----------------

const openSearchBtn = document.getElementById('btn-open-search');
const searchPanel = document.getElementById('search-panel');
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const searchResultsEl = document.getElementById('search-results');
let searchOpen = false;
let searchAbortCtl = null;
let searchDebounce = null;

function closeSearchPanel() {
  searchOpen = false;
  closeAnimatedSurface(searchPanel, { durVar: '--dropdown-close-dur', fallbackMs: 150 });
  openSearchBtn?.classList.remove('active');
}

function toggleSearchPanel() {
  if (searchOpen) {
    closeSearchPanel();
    return;
  }
  closeOtherOverlays('search');
  searchOpen = true;
  openAnimatedSurface(searchPanel);
  openSearchBtn?.classList.add('active');
  searchInput?.focus();
}

async function runPlaceSearch(query) {
  const q = String(query || '').trim();
  if (q.length < 2) {
    searchResultsEl?.replaceChildren();
    return;
  }
  searchAbortCtl?.abort();
  searchAbortCtl = new AbortController();
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: searchAbortCtl.signal,
    });
    if (!res.ok) return;
    const rows = await res.json();
    searchResultsEl?.replaceChildren();
    if (!Array.isArray(rows) || !rows.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-note';
      empty.style.padding = '12px';
      empty.textContent = 'No places found.';
      searchResultsEl?.appendChild(empty);
      return;
    }
    let itemIdx = 0;
    for (const r of rows) {
      const lat = Number(r.lat);
      const lng = Number(r.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const primary = String(r.name || (r.display_name || '').split(',')[0] || 'Place').trim().slice(0, 48);
      const sub = String(r.display_name || '').split(',').slice(1, 3).join(',').trim();
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'search-item';
      item.style.setProperty('--i', String(Math.min(itemIdx++, 5)));
      const n = document.createElement('div');
      n.className = 'search-item-name';
      n.textContent = primary;
      const s = document.createElement('div');
      s.className = 'search-item-sub';
      s.textContent = sub || formatCoords(lng, lat);
      item.append(n, s);
      item.addEventListener('click', () => {
        closeSearchPanel();
        focusPoint(lng, lat, { label: primary, fly: true, zoom: 14 });
        showToast(`${primary} — tap WALK or PEAK`);
      });
      searchResultsEl?.appendChild(item);
    }
  } catch {}
}

openSearchBtn?.addEventListener('click', toggleSearchPanel);
document.getElementById('btn-close-search')?.addEventListener('click', closeSearchPanel);
searchForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  runPlaceSearch(searchInput?.value);
});
searchInput?.addEventListener('input', () => {
  clearTimeout(searchDebounce);
  const val = searchInput.value.trim();
  if (val.length < 2) {
    searchResultsEl?.replaceChildren();
    return;
  }
  searchDebounce = setTimeout(() => runPlaceSearch(val), 350);
});

// ---------------- Focus, Point Pin & Share Card ----------------

function updatePointActionBar() {
  if (!pointActionBar) return;
  const showBar =
    focusState.type === 'point' &&
    focusState.source !== 'peak' &&
    Number.isFinite(focusState.lng) &&
    Number.isFinite(focusState.lat) &&
    !shareCardOpen;
  pointActionBar.classList.toggle('is-open', showBar);
  pointActionBar.setAttribute('aria-hidden', String(!showBar));
  pointActionBar.inert = !showBar;
  if (showBar && pointActionLabel) {
    pointActionLabel.textContent = focusState.label || 'Pinned Point';
  }
}

function syncFocusVisuals() {
  if (userPinEl) userPinEl.classList.toggle('focused', focusState.type === 'self');
  if (peakPinEl) peakPinEl.classList.toggle('focused', focusState.type === 'point' && focusState.source === 'peak');
  for (const [id, entry] of peerMarkers.entries()) {
    entry.el.classList.toggle('focused', focusState.type === 'peer' && focusState.peerId === id);
  }
  renderFindPeakButton();
  updatePointActionBar();
  if (shareLocBtn) {
    const isPoint = focusState.type === 'point';
    shareLocBtn.classList.toggle('point-mode', isPoint);
    if (shareBtnLabel) shareBtnLabel.textContent = isPoint ? 'SHARE PIN' : 'SHARE';
    const title = isPoint
      ? `Share this location (${focusState.label || 'Point'})`
      : focusState.type === 'peer'
        ? `Share ${socialCtrl.getPeerProfile(focusState.peerId).name}'s location`
        : 'Share your player location';
    shareLocBtn.title = title;
    shareLocBtn.setAttribute('aria-label', title);
  }
}

function detectPointLabel(screenPoint) {
  try {
    const box = [
      [screenPoint.x - 10, screenPoint.y - 10],
      [screenPoint.x + 10, screenPoint.y + 10],
    ];
    const features = map.queryRenderedFeatures(box);
    let fallback = null;
    for (const f of features) {
      const props = f?.properties;
      if (!props) continue;
      const raw = props['name:en'] || props.name_en || props.name;
      if (typeof raw !== 'string') continue;
      const name = raw.trim().slice(0, 48);
      if (name.length < 2) continue;
      const layerId = String(f.layer?.id || '').toLowerCase();
      if (/country|continent|ocean|state|province/.test(layerId)) continue;
      if (/poi|peak|park|building|station|transit|shop|food|amenity/.test(layerId)) return name;
      if (!fallback) fallback = name;
    }
    if (fallback) return fallback;
  } catch {}
  return 'Pinned Point';
}

function getFocusedTarget() {
  if (focusState.type === 'point' && Number.isFinite(focusState.lng) && Number.isFinite(focusState.lat)) {
    const label = focusState.label || 'Pinned Point';
    return { kind: 'point', isSelf: false, lng: focusState.lng, lat: focusState.lat, label, title: label, sharedBy: focusState.sharedBy || null };
  }
  if (focusState.type === 'peer' && focusState.peerId) {
    const p = socialCtrl.getPeerProfile(focusState.peerId);
    const live = peers.get(focusState.peerId);
    const lng = live && Number.isFinite(live.lng) ? live.lng : (Number.isFinite(p.lng) ? p.lng : NaN);
    const lat = live && Number.isFinite(live.lat) ? live.lat : (Number.isFinite(p.lat) ? p.lat : NaN);
    if (Number.isFinite(lng) && Number.isFinite(lat)) {
      const name = p.name || 'Player';
      return { kind: 'player', isSelf: false, peerId: focusState.peerId, subjectName: name, lng, lat, label: `${name}'s location`, title: `${name}'s location` };
    }
  }
  return { kind: 'player', isSelf: true, subjectName: myName, lng: myLngLat[0], lat: myLngLat[1], label: `${myName}'s location`, title: 'Your location' };
}

function buildShareUrl(target) {
  const url = new URL(`${location.origin}${location.pathname}`);
  url.searchParams.set('lat', Number(target.lat).toFixed(6));
  url.searchParams.set('lng', Number(target.lng).toFixed(6));
  url.searchParams.set('focus', target.kind);
  url.searchParams.set('label', target.label.slice(0, 48));
  if (myName) url.searchParams.set('by', myName.slice(0, 24));
  return url.toString();
}

function buildShareText(target) {
  const coords = formatCoords(target.lng, target.lat);
  if (target.kind === 'player' && target.isSelf) return `Find me on bibo.run! (${coords}):`;
  if (target.kind === 'player') return `${target.subjectName}'s location on bibo.run (${coords}):`;
  return `Meet at ${target.label} on bibo.run (${coords}):`;
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function shareTargetExternally(target) {
  const url = buildShareUrl(target);
  const text = buildShareText(target);
  const title = `bibo.run — ${target.title}`;
  if (navigator.share) {
    try {
      await navigator.share({ title, text, url });
      showToast('Location shared!');
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') return false;
    }
  }
  const copied = await copyTextToClipboard(url);
  showToast(copied ? 'Location link copied!' : 'Could not share link');
  return copied;
}

function clearPointPin({ resetFocus = true } = {}) {
  if (pointMarker) {
    pointMarker.remove();
    pointMarker = null;
    pointPinLabelEl = null;
  }
  if (resetFocus && focusState.type === 'point' && focusState.source !== 'peak') {
    focusState = { type: 'self' };
    syncFocusVisuals();
  } else {
    updatePointActionBar();
  }
}

function refreshShareCardCoords() {
  if (!shareCardOpen || !shareCardCoordsEl) return;
  const target = getFocusedTarget();
  const coords = formatCoords(target.lng, target.lat);
  if (target.kind === 'player' && target.isSelf) {
    shareCardCoordsEl.textContent = hasRealGps ? coords : `${coords} • Tap GPS for live lock`;
  } else {
    shareCardCoordsEl.textContent = `${coords} • ${formatDist(haversineM(myLngLat, [target.lng, target.lat]))}`;
  }
}

function focusSelf({ fly = false, announce = false } = {}) {
  cancelPeakCameraSequence({ finalize: true });
  clearPointPin({ resetFocus: false });
  closePlayerCard({ resetFocus: false });
  closeShareCard();
  focusState = { type: 'self' };
  syncFocusVisuals();
  if (fly) map.flyTo({ center: myLngLat, zoom: Math.max(map.getZoom(), 15.5), pitch: 0, bearing: 0, speed: 1.5 });
  if (announce) showToast('Focus: Your location');
}

function focusPoint(lng, lat, { label = 'Pinned Point', sharedBy = null, fly = false, zoom = null, source = null } = {}) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
  closePlayerCard({ resetFocus: false });
  closeShareCard();
  const cleanLabel = String(label || 'Pinned Point').trim().slice(0, 48) || 'Pinned Point';
  const cleanBy = sharedBy ? String(sharedBy).trim().slice(0, 24) : null;
  focusState = { type: 'point', lng, lat, label: cleanLabel, sharedBy: cleanBy, source };

  if (!pointMarker) {
    const el = document.createElement('div');
    el.className = 'point-pin';
    const inner = document.createElement('div');
    inner.className = 'point-pin-inner';
    pointPinLabelEl = document.createElement('span');
    pointPinLabelEl.className = 'pin-label';
    const head = document.createElement('div');
    head.className = 'point-pin-head';
    const dot = document.createElement('span');
    dot.className = 'point-pin-dot';
    head.appendChild(dot);
    const stem = document.createElement('span');
    stem.className = 'point-pin-stem';
    inner.append(pointPinLabelEl, head, stem);
    el.appendChild(inner);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      clearPointPin({ resetFocus: true });
      showToast('Pin cleared');
    });
    pointMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([lng, lat]).addTo(map);
  } else {
    pointMarker.setLngLat([lng, lat]);
  }
  if (pointPinLabelEl) {
    pointPinLabelEl.textContent = cleanBy ? `${cleanLabel} • by ${cleanBy}` : cleanLabel;
  }
  syncFocusVisuals();
  if (fly) {
    const targetZoom = Number.isFinite(zoom) ? zoom : Math.max(map.getZoom(), 16);
    map.flyTo({ center: [lng, lat], zoom: targetZoom, speed: 1.5 });
  }
}

function openShareCard() {
  closeOtherOverlays('share');
  if (shareCard?._closeTimer) {
    clearTimeout(shareCard._closeTimer);
    shareCard._closeTimer = null;
  }
  shareCard?.replaceChildren();
  shareCardOpen = true;
  updatePointActionBar();

  if (focusState.type === 'self' && !hasRealGps) {
    locateUser({ fly: false, announce: false });
  }

  const target = getFocusedTarget();
  const head = document.createElement('div');
  head.className = 'row-head';
  const meta = document.createElement('div');
  meta.className = 'row-meta';
  const tag = document.createElement('span');
  tag.className = `focus-tag${target.kind === 'point' ? ' point' : ''}`;
  tag.textContent = target.kind === 'point' ? 'PINNED POINT' : target.isSelf ? 'YOUR LOCATION' : 'PLAYER';
  const title = document.createElement('div');
  title.className = 'row-name';
  title.style.marginTop = '4px';
  title.textContent = target.title;
  const coords = document.createElement('div');
  coords.className = 'row-sub';
  shareCardCoordsEl = coords;
  refreshShareCardCoords();
  meta.append(tag, title, coords);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'mini-btn';
  closeBtn.type = 'button';
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', () => { closeShareCard(); updatePointActionBar(); });
  head.append(meta, closeBtn);

  const actions = document.createElement('div');
  actions.className = 'row-actions';
  if (target.kind === 'player' && target.isSelf && !hasRealGps) {
    const gpsNeedBtn = document.createElement('button');
    gpsNeedBtn.type = 'button';
    gpsNeedBtn.className = 'mini-btn primary';
    gpsNeedBtn.textContent = 'ENABLE GPS';
    gpsNeedBtn.addEventListener('click', () => {
      closeShareCard();
      locateUser({ fly: true, announce: true });
    });
    actions.append(gpsNeedBtn);
  } else {
    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'mini-btn primary';
    shareBtn.textContent = 'SHARE LINK';
    shareBtn.addEventListener('click', () => shareTargetExternally(getFocusedTarget()));
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-btn gold';
    copyBtn.textContent = 'COPY LINK';
    copyBtn.addEventListener('click', async () => {
      const copied = await copyTextToClipboard(buildShareUrl(getFocusedTarget()));
      showToast(copied ? 'Location link copied!' : 'Could not copy link');
    });
    actions.append(shareBtn, copyBtn);
  }

  shareCard?.append(head, actions);

  const friendIds = Object.keys(socialCtrl.social.friends).filter((id) => !socialCtrl.social.blocked[id]);
  if (friendIds.length) {
    const secLabel = document.createElement('div');
    secLabel.className = 'share-section-label';
    secLabel.textContent = `SEND TO FRIENDS (${friendIds.length})`;
    shareCard?.appendChild(secLabel);

    const list = document.createElement('div');
    list.className = 'share-friends-list';
    for (const id of friendIds) {
      const f = socialCtrl.getPeerProfile(id);
      const live = peers.get(id);
      const row = document.createElement('div');
      row.className = 'share-friend-row';
      const img = document.createElement('img');
      img.className = 'row-avatar';
      img.src = f.avatarUrl || DEFAULT_AVATAR;
      img.alt = f.name;
      const fm = document.createElement('div');
      fm.className = 'row-meta';
      const fn = document.createElement('div');
      fn.className = 'row-name';
      fn.textContent = f.name;
      const fs = document.createElement('div');
      fs.className = 'row-sub';
      fs.textContent = live ? '● Online' : 'Offline';
      fm.append(fn, fs);
      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'mini-btn primary';
      sendBtn.textContent = 'SEND';
      sendBtn.addEventListener('click', () => {
        if (socialCtrl.sendLocationToFriend(id, getFocusedTarget())) {
          sendBtn.textContent = 'SENT ✓';
          sendBtn.disabled = true;
        }
      });
      row.append(img, fm, sendBtn);
      list.appendChild(row);
    }
    shareCard?.appendChild(list);
  }
  openAnimatedSurface(shareCard);
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (summitCtrl.isLightboxOpen()) summitCtrl.closePhotoLightbox();
  else if (summitCtrl.isSummitModalOpen()) summitCtrl.closeSummitModal();
  else if (summitCtrl.isPeakCardOpen()) summitCtrl.closePeakRegister();
  else if (summitCtrl.isPassportOpen()) summitCtrl.closePassport();
  else if (trailStartTargetBearing !== null) hideTrailStartBanner();
  else if (searchOpen) closeSearchPanel();
  else if (shareCardOpen) { closeShareCard(); updatePointActionBar(); }
  else if (socialCtrl.isPanelOpen()) socialCtrl.closePanel();
  else if (socialCtrl.getSelectedPeerId()) closePlayerCard({ resetFocus: true });
});

shareLocBtn?.addEventListener('click', () => {
  if (shareCardOpen) { closeShareCard(); updatePointActionBar(); }
  else openShareCard();
});

map.on('click', (e) => {
  try {
    if (map.getLayer?.('bibo-conquered-peaks-layer')) {
      const hitFlags = map.queryRenderedFeatures(e.point, { layers: ['bibo-conquered-peaks-layer'] });
      if (hitFlags && hitFlags.length) return;
    }
  } catch {}
  if (summitCtrl.isLightboxOpen()) { summitCtrl.closePhotoLightbox(); return; }
  if (summitCtrl.isSummitModalOpen()) { summitCtrl.closeSummitModal(); return; }
  if (summitCtrl.isPeakCardOpen()) { summitCtrl.closePeakRegister(); return; }
  if (summitCtrl.isPassportOpen()) { summitCtrl.closePassport(); return; }
  if (searchOpen) { closeSearchPanel(); return; }
  if (shareCardOpen) { closeShareCard(); updatePointActionBar(); return; }
  if (socialCtrl.getSelectedPeerId()) { closePlayerCard({ resetFocus: true }); return; }
  if (gpsRadarState === 'retry') setGpsRadarState('hidden');
  const label = detectPointLabel(e.point);
  focusPoint(e.lngLat.lng, e.lngLat.lat, { label, fly: false });
});

// ---------------- Fast Two-Stage GPS & Session Lifecycle ----------------

function stopGeoWatch() {
  if (geoWatchId !== null && navigator.geolocation?.clearWatch) {
    try { navigator.geolocation.clearWatch(geoWatchId); } catch {}
    geoWatchId = null;
  }
}

function applyGpsPosition(pos, { fly = false, announce = false, fromWatch = false } = {}) {
  const { longitude: lng, latitude: lat, accuracy, heading, speed } = pos.coords;
  const acc = Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 30;
  if (!isValidLocalGps(lng, lat, acc)) {
    if (!fromWatch && !hasRealGps) {
      window.__biboLoader?.setStage('gps', 'skip');
      if (announce) showToast('Waiting for accurate GPS fix...');
      syncPeerMarkers();
    }
    return false;
  }

  // Update heading cone & live follow from GPS course when moving (fallback when magnetometer unavailable)
  if (Number.isFinite(heading) && (!Number.isFinite(speed) || speed >= 0.7)) {
    feedHeadingSample(heading, { fromGps: true });
  }

  const firstFix = !hasRealGps;
  hasRealGps = true;
  lastRealGpsLngLat = [lng, lat];
  lastGpsAccuracy = acc;
  saveJson(STORE.lastGps, [lng, lat]);

  if (firstFix && gpsRadarState !== 'hidden') {
    setGpsRadarState('locked');
  } else if (firstFix) {
    setGpsRadarState('hidden');
  }

  placeUserPin(lng, lat);
  if (firstFix) {
    rebuildPeersAndMarkers();
    startAmbientWalkersLoop();
  }
  refreshAreaHighestPeak(lng, lat);
  if (firstFix) socialCtrl.persistPlayerProfile(lng, lat);

  window.__biboLoader?.setStage(
    'gps',
    'done',
    STRICT_REAL_DEVICE_GATE && !isDeviceVerified() ? 'CONNECTING LIVE MAP...' : 'MAP READY!'
  );

  if (fly || (firstFix && !initialSharedLoc && !initialGpsCentered)) {
    initialGpsCentered = true;
    compassCentered = true;
    if (!mapLoaded) map.jumpTo({ center: [lng, lat], zoom: 16, pitch: 0, bearing: 0 });
    else map.flyTo({ center: [lng, lat], zoom: 16, pitch: 0, bearing: 0, offset: [0, 0], speed: 1.8 });
  } else if (compassFollowMode && mapLoaded && !peakAnimStage) {
    // Unified rAF camera loop smoothly tracks both GPS position and live phone heading
    scheduleCompassCameraSync({ force: true });
  }

  if (announce) showToast('Located!');
  if (!isPageActive() || isAutomatedBrowser()) return true;
  if (!isValidRealGps(lng, lat, acc)) {
    if (!fromWatch) startGeoWatch();
    return false;
  }

  if (STRICT_REAL_DEVICE_GATE && !isDeviceVerified()) {
    verifyRealDeviceForSpawn(lng, lat, acc, { announce }).then((ok) => {
      syncPeerMarkers();
      if (ok) trackPresence();
    });
    return true;
  }

  maybeSendDeviceHeartbeat(lng, lat, acc);
  const now = Date.now();
  if (!fromWatch || now - lastGeoBroadcast > 3000) {
    lastGeoBroadcast = now;
    syncPeerMarkers();
    if (!channel || !channelConnected || (STRICT_REAL_DEVICE_GATE && !channelJoinedVerified)) {
      reconnectRealtimeChannel().catch(() => {});
    } else {
      trackPresence();
    }
  }
  return true;
}

function startGeoWatch() {
  if (!navigator.geolocation?.watchPosition || geoWatchId !== null || !isPageActive()) return;
  geoWatchId = navigator.geolocation.watchPosition(
    (pos) => applyGpsPosition(pos, { fly: false, announce: false, fromWatch: true }),
    () => {},
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 }
  );
}

function locateUser({ fly = true, announce = false } = {}) {
  const gpsBtn = document.getElementById('gps-locate-btn');
  if (isAutomatedBrowser()) {
    window.__biboLoader?.setStage('gps', 'skip');
    window.__biboLoader?.setStage('live', 'skip');
    if (announce) showToast('Real device required to spawn');
    syncPeerMarkers();
    return;
  }
  if (!navigator.geolocation) {
    window.__biboLoader?.setStage('gps', 'skip');
    if (mapLoaded && !hasRealGps) setGpsRadarState('retry');
    if (announce) showToast('Real GPS required to mark your spot');
    syncPeerMarkers();
    return;
  }
  if (gpsBtn) gpsBtn.dataset.locating = '1';
  if (!hasRealGps && mapLoaded) setGpsRadarState('searching');
  window.__biboLoader?.setStage('gps', 'active');

  const finishLocating = () => { if (gpsBtn) delete gpsBtn.dataset.locating; };

  const requestHighAccuracy = () => {
    navigator.geolocation.getCurrentPosition(
      (pos) => { finishLocating(); applyGpsPosition(pos, { fly, announce, fromWatch: false }); },
      (err) => {
        finishLocating();
        if (!hasRealGps) {
          pendingFindPeakAction = false;
          window.__biboLoader?.setStage('gps', 'skip');
          if (STRICT_REAL_DEVICE_GATE) window.__biboLoader?.setStage('live', 'skip');
          if (mapLoaded) setGpsRadarState('retry');
          syncPeerMarkers();
          if (announce || err?.code === 1) {
            showToast(err?.code === 1 ? 'Allow Location access to mark your spot' : 'Enable GPS to mark your spot');
          }
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  };

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const accepted = applyGpsPosition(pos, { fly, announce, fromWatch: false });
      if (accepted) {
        finishLocating();
        startGeoWatch();
      } else {
        requestHighAccuracy();
      }
    },
    () => requestHighAccuracy(),
    { enableHighAccuracy: false, timeout: 2500, maximumAge: 120000 }
  );
}

document.getElementById('gps-locate-btn')?.addEventListener('click', () => {
  requestCompassPermissionIfNeeded();
  focusSelf({ fly: false, announce: false });
  if (!hasRealGps) {
    showToast('Locating...');
    locateUser({ fly: true, announce: true });
    return;
  }
  if (compassFollowMode) {
    setCompassFollowMode(false, { announce: true });
    compassCentered = true;
    try {
      map.flyTo({
        center: lastRealGpsLngLat || myLngLat,
        zoom: 16,
        pitch: 0,
        bearing: 0,
        offset: [0, 0],
        duration: 600,
      });
    } catch {}
    return;
  }
  if (compassCentered || activeWalk) {
    setCompassFollowMode(true, { snapCamera: true, announce: true });
    return;
  }
  compassCentered = true;
  try {
    map.flyTo({
      center: lastRealGpsLngLat || myLngLat,
      zoom: Math.max(map.getZoom?.() || 16, 16),
      pitch: 0,
      bearing: 0,
      offset: [0, 0],
      duration: 650,
    });
  } catch {}
  showToast('Centered — tap again for compass follow');
});

let tabBus = null;
try {
  if (typeof BroadcastChannel !== 'undefined') tabBus = new BroadcastChannel('bibo-map-tab-v1');
} catch {}

function pauseSession({ unload = false } = {}) {
  if (unload) pageUnloading = true;
  stopGeoWatch();
  stopAmbientWalkersLoop();
  untrackPresence();
  // Only revoke server spawn pass on full unload so brief app/tab switches
  // keep the 20-minute pass and instantly reappear in Realtime presence on return.
  if (unload && STRICT_REAL_DEVICE_GATE) sendDeviceLeave();
  if (unload) {
    try { tabBus?.postMessage({ type: 'release', tabId }); } catch {}
    try {
      const rm = channel && supabaseClient ? supabaseClient.removeChannel?.(channel) : null;
      if (rm && typeof rm.catch === 'function') rm.catch(() => {});
    } catch {}
  }
}

async function resumeSession({ claim = true } = {}) {
  pageUnloading = false;
  if (parentHidden) return;
  if (claim) {
    yieldedToOtherTab = false;
    try { tabBus?.postMessage({ type: 'claim', tabId, playerId: myId }); } catch {}
  }
  if (!isPageActive()) return;
  startGeoWatch();
  if (hasRealGps) {
    rebuildPeersAndMarkers();
    startAmbientWalkersLoop();
  }
  socialCtrl.syncFromSupabase();
  if (STRICT_REAL_DEVICE_GATE && hasRealGps && !isDeviceVerified()) {
    const ok = await verifyRealDeviceForSpawn(myLngLat[0], myLngLat[1], lastGpsAccuracy, { force: true });
    if (!ok) return;
  }
  if (!channel || !channelConnected || (STRICT_REAL_DEVICE_GATE && isDeviceVerified() && !channelJoinedVerified)) {
    await reconnectRealtimeChannel();
    return;
  }
  trackPresence();
}

tabBus?.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.tabId === tabId) return;
  if (d.type === 'claim') {
    yieldedToOtherTab = true;
    stopGeoWatch();
    untrackPresence();
    if (d.playerId && d.playerId !== myId) {
      myId = String(d.playerId);
      peers.delete(myId);
      syncPeerMarkers();
    }
  } else if (d.type === 'release') {
    if (!parentHidden && !pageUnloading) resumeSession({ claim: true });
  }
});

window.addEventListener('storage', (e) => {
  if (e.key === STORE.id && e.newValue && e.newValue !== myId) {
    myId = e.newValue;
    peers.delete(myId);
    syncPeerMarkers();
    if (isPageActive()) trackPresence();
  }
});
// Keep presence active across brief app/tab switches; only untrack on actual tab close.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) resumeSession({ claim: true });
});
window.addEventListener('focus', () => {
  if (!parentHidden && yieldedToOtherTab) resumeSession({ claim: true });
});
window.addEventListener('pagehide', (e) => {
  if (!e.persisted) pauseSession({ unload: true });
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted || !document.hidden) resumeSession({ claim: true });
});
window.addEventListener('beforeunload', () => pauseSession({ unload: true }));
document.addEventListener('freeze', () => stopGeoWatch());
document.addEventListener('resume', () => resumeSession({ claim: true }));

// ---------------- Boot Immediately in Parallel ----------------

if (STRICT_REAL_DEVICE_GATE && !isAutomatedBrowser()) {
  if (TURNSTILE_SITE_KEY) loadTurnstileScript().catch(() => {});
  ensureAuthSession()
    .then(() => connectRealtimeChannel())
    .catch(() => { window.__biboLoader?.setStage('live', 'skip'); });
} else if (!isAutomatedBrowser()) {
  socialCtrl.syncFromSupabase();
}

if (isPageActive() && !isAutomatedBrowser()) {
  locateUser({ fly: !initialSharedLoc, announce: false });
  startGeoWatch();
}

map.once('load', () => {
  mapLoaded = true;
  window.__biboLoader?.setStage('map', 'done', 'MAP READY!');
  socialCtrl.updateBadges();
  summitCtrl.refreshConqueredFlagsOnMap();
  if (hasRealGps && lastRealGpsLngLat) {
    placeUserPin(lastRealGpsLngLat[0], lastRealGpsLngLat[1]);
    setGpsRadarState('hidden');
    rebuildPeersAndMarkers();
    startAmbientWalkersLoop();
  } else if (!initialSharedLoc && !isAutomatedBrowser()) {
    const gpsLocating = document.getElementById('gps-locate-btn')?.dataset.locating === '1';
    setGpsRadarState(gpsLocating || geoWatchId !== null ? 'searching' : 'retry');
  }
  syncFocusVisuals();
  if (initialSharedLoc) {
    focusPoint(initialSharedLoc.lng, initialSharedLoc.lat, {
      label: initialSharedLoc.label,
      sharedBy: initialSharedLoc.sharedBy,
      fly: false,
    });
  }
  if (isPageActive()) {
    try { tabBus?.postMessage({ type: 'claim', tabId, playerId: myId }); } catch {}
    if (!hasRealGps && geoWatchId === null) {
      locateUser({ fly: !initialSharedLoc, announce: false });
      startGeoWatch();
    }
  }
});

// ---------------- Service Worker Registration + Auto-Update Pill ----------------

const updateChip = document.getElementById('update-chip');
let waitingSw = null;
let reloadedForSw = false;

updateChip?.addEventListener('click', () => {
  if (waitingSw) {
    waitingSw.postMessage({ type: 'SKIP_WAITING' });
  } else {
    location.reload();
  }
});

if ('serviceWorker' in navigator) {
  const showUpdateReady = (worker) => {
    waitingSw = worker;
    // If idle (no active walk/chat/summit flow), activate smoothly; otherwise show 1-tap Update chip!
    if (
      !activeWalk &&
      !socialCtrl.isPanelOpen() &&
      !summitCtrl.isSummitModalOpen() &&
      !summitCtrl.isPassportOpen() &&
      !summitCtrl.isPeakCardOpen() &&
      worker
    ) {
      worker.postMessage({ type: 'SKIP_WAITING' });
      return;
    }
    updateChip?.classList.remove('hidden');
  };

  navigator.serviceWorker.addEventListener?.('controllerchange', () => {
    if (reloadedForSw) return;
    reloadedForSw = true;
    location.reload();
  });

  const regSw = () =>
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          showUpdateReady(reg.waiting);
        }
        reg.addEventListener?.('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              showUpdateReady(nw);
            }
          });
        });
      })
      .catch(() => {});

  if (document.readyState === 'complete') regSw();
  else window.addEventListener('load', regSw);
}
