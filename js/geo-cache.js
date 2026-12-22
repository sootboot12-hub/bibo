// bibo.run — Lightweight Supabase Shared Geo-Cache + Local Route Cache
// Uses raw fetch() against PostgREST (zero @supabase/supabase-js dependency) so
// both the main thread and Web Worker can race shared peak/route lookups at T=0.

const SUPABASE_URL = 'https://pqrrgnvjocofeazswerw.supabase.co';
const SUPABASE_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const ROUTE_CACHE_KEY = 'bibo_route_cache_v1';
const ROUTE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LOCAL_ROUTES = 16;
const SHARED_PEAK_TTL_MS = 30 * 24 * 60 * 60 * 1000;  // 30 days (mountains don't move)
const SHARED_ROUTE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

const memRoutes = new Map(); // key -> { ts, route }

export function makeSharedPeakKey(lng, lat, radiusKm = 5) {
  const scale = radiusKm <= 10 ? 100 : 20;
  return `p${Math.round(radiusKm)}:${Math.round(lat * scale)},${Math.round(lng * scale)}`;
}

export function makeSharedRouteKey(startLngLat, goalLngLat) {
  // ~220 m quantization grid for fast shared hits while preserving trail accuracy
  const sLat = Math.round(startLngLat[1] * 500);
  const sLng = Math.round(startLngLat[0] * 500);
  const gLat = Math.round(goalLngLat[1] * 500);
  const gLng = Math.round(goalLngLat[0] * 500);
  return `r:${sLat},${sLng}:${gLat},${gLng}`;
}

export function readLocalRouteCache(startLngLat, goalLngLat) {
  const key = makeSharedRouteKey(startLngLat, goalLngLat);
  const now = Date.now();
  const mem = memRoutes.get(key);
  if (mem && now - mem.ts < ROUTE_TTL_MS) return mem.route;

  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(ROUTE_CACHE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw);
    const entry = map?.[key];
    if (!entry || now - Number(entry.ts || 0) > ROUTE_TTL_MS) return null;
    memRoutes.set(key, { ts: Number(entry.ts), route: entry.route });
    return entry.route;
  } catch {
    return null;
  }
}

export function writeLocalRouteCache(startLngLat, goalLngLat, compactRoute) {
  if (!compactRoute?.p) return;
  const key = makeSharedRouteKey(startLngLat, goalLngLat);
  const now = Date.now();
  memRoutes.set(key, { ts: now, route: compactRoute });
  if (memRoutes.size > 32) memRoutes.clear();

  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(ROUTE_CACHE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[key] = { ts: now, route: compactRoute };
    const keys = Object.keys(map);
    if (keys.length > MAX_LOCAL_ROUTES) {
      keys.sort((a, b) => Number(map[a]?.ts || 0) - Number(map[b]?.ts || 0));
      for (const oldKey of keys.slice(0, keys.length - MAX_LOCAL_ROUTES)) {
        delete map[oldKey];
      }
    }
    localStorage.setItem(ROUTE_CACHE_KEY, JSON.stringify(map));
  } catch {}
}

export async function getSharedGeoCache(cacheKey, { kind, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!cacheKey || typeof fetchImpl !== 'function') return null;
  const maxAgeMs = kind === 'peak' ? SHARED_PEAK_TTL_MS : SHARED_ROUTE_TTL_MS;
  const url = `${SUPABASE_URL}/rest/v1/bibo_geo_cache?cache_key=eq.${encodeURIComponent(cacheKey)}&select=payload,updated_at&limit=1`;
  try {
    const res = await fetchImpl(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        Accept: 'application/json',
      },
      signal,
    });
    if (!res.ok) return null;
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row?.payload) return null;
    const updatedMs = Date.parse(row.updated_at || '');
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs > maxAgeMs) return null;
    return row.payload;
  } catch {
    return null;
  }
}

export function putSharedGeoCache(cacheKey, kind, payload, { fetchImpl = globalThis.fetch } = {}) {
  if (!cacheKey || !payload || typeof fetchImpl !== 'function') return;
  const url = `${SUPABASE_URL}/rest/v1/rpc/bibo_put_geo_cache`;
  fetchImpl(url, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      p_key: cacheKey,
      p_kind: kind,
      p_payload: payload,
    }),
  }).catch(() => {});
}
