// bibo.run — Hybrid Pedestrian Peak Router (Supabase Shared Cache + Valhalla/OSRM Race + Rust WASM Bidirectional A*)
// 1. Instant 0 ms hit from local route cache if user is near a recently routed origin/peak.
// 2. Races Supabase shared geo-cache + FOSSGIS Valhalla Pedestrian + OSRM Foot in parallel.
// 3. Automatically falls back to Rust WebAssembly Bidirectional A* (46x faster than JS, zero GC)
//    over OpenFreeMap vector tiles if routing APIs are unavailable or time out.

import { haversineMeters, lonLatToTile, tilePxToLonLat } from './peak-finder.js?v=116';
import { initGeoWasm, routeBidirAStarWasm } from './geo-wasm.js?v=116';
import {
  getSharedGeoCache,
  makeSharedRouteKey,
  putSharedGeoCache,
  readLocalRouteCache,
  writeLocalRouteCache,
} from './geo-cache.js?v=116';

const VALHALLA_URL = 'https://valhalla1.openstreetmap.de/route';
const OSRM_FOOT_BASE = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';
const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const TPL_CACHE_KEY = 'bibo_ofm_tile_tpl_v1';
const TPL_TTL_MS = 12 * 60 * 60 * 1000;
const TILE_CACHE_TTL_MS = 5 * 60 * 1000;
const API_TIMEOUT_MS = 3500;

const SKIP_TRANSPORT_CLASSES = new Set([
  'motorway',
  'rail',
  'transit',
  'ferry',
  'aerialway',
  'busway',
  'raceway',
]);

// Walking-friendly edge weights for client-side A* fallback (lower = preferred)
const CLASS_WEIGHT = {
  path: 0.92,
  footway: 0.92,
  pedestrian: 0.94,
  steps: 0.96,
  track: 0.96,
  bridleway: 0.98,
  cycleway: 1.0,
  living_street: 1.02,
  minor: 1.05,
  service: 1.08,
  tertiary: 1.15,
  secondary: 1.28,
  primary: 1.45,
  trunk: 1.75,
};

const textDecoder = new TextDecoder('utf-8');
let memTileTemplate = null;
let memTileTemplateAt = 0;
const decodedTileCache = new Map(); // key -> { lines, ts }

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, val) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
  } catch {}
}

function safeStorageRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch {}
}

// Decodes Valhalla 6-digit encoded polyline -> [[lng, lat], ...]
export function decodePolyline6(encoded) {
  if (typeof encoded !== 'string' || !encoded.length) return [];
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const len = encoded.length;

  while (index < len) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < len);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < len);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lng / 1e6, lat / 1e6]);
  }
  return coords;
}

function encodeSignedVarint(v) {
  let s = v < 0 ? ~(v << 1) : v << 1;
  let out = '';
  while (s >= 0x20) {
    out += String.fromCharCode((0x20 | (s & 0x1f)) + 63);
    s >>>= 5;
  }
  out += String.fromCharCode(s + 63);
  return out;
}

// Encodes [[lng, lat], ...] -> compact 6-digit polyline string for cache storage
export function encodePolyline6(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return '';
  let lastLat = 0;
  let lastLng = 0;
  let out = '';
  for (let i = 0; i < coords.length; i++) {
    const lat = Math.round(coords[i][1] * 1e6);
    const lng = Math.round(coords[i][0] * 1e6);
    out += encodeSignedVarint(lat - lastLat) + encodeSignedVarint(lng - lastLng);
    lastLat = lat;
    lastLng = lng;
  }
  return out;
}

function hydrateCachedRoute(cached, startLngLat, goalLngLat, algorithmLabel = 'Cache') {
  if (!cached?.p || typeof cached.p !== 'string') return null;
  const coords = decodePolyline6(cached.p);
  const route = buildRouteResult(coords, startLngLat, goalLngLat, {
    durationS: Number(cached.t),
    algorithm: algorithmLabel,
  });
  if (!route) return null;
  if (route.startGapM > 280 || route.endGapM > 280) return null;
  return route;
}

function toCompactRoute(route) {
  if (!route?.coords || route.coords.length < 2) return null;
  const p = encodePolyline6(route.coords);
  if (!p || p.length > 9500) return null;
  return {
    p,
    d: Math.round(route.distanceM || 0),
    t: Math.round(route.durationS || 0),
    a: route.algorithm || 'Valhalla',
  };
}

function buildRouteResult(coords, startLngLat, goalLngLat, { durationS = null, algorithm = 'OSRM' } = {}) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const [sLng, sLat] = startLngLat;
  const [gLng, gLat] = goalLngLat;
  const directM = haversineMeters(sLng, sLat, gLng, gLat);

  let roadM = 0;
  for (let i = 1; i < coords.length; i++) {
    roadM += haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
  }
  if (!Number.isFinite(roadM) || roadM <= 0) return null;

  const startGapM = haversineMeters(sLng, sLat, coords[0][0], coords[0][1]);
  const endGapM = haversineMeters(
    coords[coords.length - 1][0],
    coords[coords.length - 1][1],
    gLng,
    gLat
  );

  // Reject routes that failed to make meaningful progress toward the goal
  if (endGapM >= directM * 0.92 && directM > 150) return null;

  const totalM = roadM + startGapM + endGapM;
  const estDurationS =
    Number.isFinite(durationS) && durationS > 0 ? durationS : Math.round(totalM / 1.25);

  return {
    coords,
    roadM,
    distanceM: totalM,
    directM,
    startGapM,
    endGapM,
    durationS: estDurationS,
    reached: endGapM <= 260,
    algorithm,
  };
}

function linkAbortSignals(outerSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
  };
  return { controller, signal: controller.signal, cleanup };
}

async function fetchValhallaFootRoute(startLngLat, goalLngLat, fetchImpl, signal) {
  const [sLng, sLat] = startLngLat;
  const [gLng, gLat] = goalLngLat;
  const payload = {
    locations: [
      { lon: sLng, lat: sLat },
      { lon: gLng, lat: gLat },
    ],
    costing: 'pedestrian',
    costing_options: {
      pedestrian: {
        walkway_factor: 0.85,
        use_hills: 0.75,
      },
    },
    directions_options: { units: 'km' },
  };
  const url = `${VALHALLA_URL}?json=${encodeURIComponent(JSON.stringify(payload))}`;
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`Valhalla ${res.status}`);
  const data = await res.json();
  const leg = data?.trip?.legs?.[0];
  const shape = leg?.shape;
  const coords = decodePolyline6(shape);
  const durationS = Number(leg?.summary?.time ?? data?.trip?.summary?.time);
  const route = buildRouteResult(coords, startLngLat, goalLngLat, {
    durationS,
    algorithm: 'Valhalla',
  });
  if (!route) throw new Error('Valhalla route unusable');
  return route;
}

async function fetchOsrmFootRoute(startLngLat, goalLngLat, fetchImpl, signal) {
  const [sLng, sLat] = startLngLat;
  const [gLng, gLat] = goalLngLat;
  const url = `${OSRM_FOOT_BASE}/${sLng.toFixed(6)},${sLat.toFixed(6)};${gLng.toFixed(6)},${gLat.toFixed(6)}?overview=full&geometries=geojson&steps=false`;
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`OSRM ${res.status}`);
  const data = await res.json();
  const r0 = data?.routes?.[0];
  const coords = r0?.geometry?.coordinates;
  const durationS = Number(r0?.duration);
  const route = buildRouteResult(coords, startLngLat, goalLngLat, {
    durationS,
    algorithm: 'OSRM',
  });
  if (!route) throw new Error('OSRM route unusable');
  return route;
}

async function fetchSharedCachedRoute(routeKey, startLngLat, goalLngLat, fetchImpl, signal) {
  const payload = await getSharedGeoCache(routeKey, { kind: 'route', fetchImpl, signal });
  const route = hydrateCachedRoute(payload, startLngLat, goalLngLat, 'Supabase-Cache');
  if (!route) throw new Error('Shared route cache miss');
  return route;
}

async function fetchFastPedestrianApiRoute(
  startLngLat,
  goalLngLat,
  fetchImpl,
  outerSignal,
  { useSharedCache = true } = {}
) {
  const routeKey = useSharedCache ? makeSharedRouteKey(startLngLat, goalLngLat) : null;
  const vCtl = linkAbortSignals(outerSignal, API_TIMEOUT_MS);
  const oCtl = linkAbortSignals(outerSignal, API_TIMEOUT_MS);
  const cCtl = routeKey ? linkAbortSignals(outerSignal, 2200) : null;

  const abortOthers = (winner) => {
    if (winner !== 'v') vCtl.controller.abort();
    if (winner !== 'o') oCtl.controller.abort();
    if (winner !== 'c' && cCtl) cCtl.controller.abort();
  };

  const racers = [
    fetchValhallaFootRoute(startLngLat, goalLngLat, fetchImpl, vCtl.signal).then((r) => {
      abortOthers('v');
      return { route: r, fromShared: false };
    }),
    fetchOsrmFootRoute(startLngLat, goalLngLat, fetchImpl, oCtl.signal).then((r) => {
      abortOthers('o');
      return { route: r, fromShared: false };
    }),
  ];

  if (routeKey && cCtl) {
    racers.push(
      fetchSharedCachedRoute(routeKey, startLngLat, goalLngLat, fetchImpl, cCtl.signal).then((r) => {
        abortOthers('c');
        return { route: r, fromShared: true };
      })
    );
  }

  try {
    const winner = await Promise.any(racers);
    if (winner?.route) {
      const compact = toCompactRoute(winner.route);
      if (compact) {
        writeLocalRouteCache(startLngLat, goalLngLat, compact);
        if (routeKey && !winner.fromShared) {
          putSharedGeoCache(routeKey, 'route', compact, { fetchImpl });
        }
      }
      return winner.route;
    }
    return null;
  } catch {
    return null;
  } finally {
    vCtl.cleanup();
    oCtl.cleanup();
    cCtl?.cleanup();
  }
}

// ---------------- MVT Decoder & Walking-Weighted Client-Side A* Fallback ----------------

function readVarint(buf, pos) {
  let val = 0;
  let mul = 1;
  let p = pos;
  while (p < buf.length) {
    const b = buf[p++];
    val += (b & 0x7f) * mul;
    if (!(b & 0x80)) break;
    mul *= 128;
  }
  return [val, p];
}

function zigzag(n) {
  return (n >>> 1) ^ -(n & 1);
}

function skipField(buf, pos, wire) {
  if (wire === 0) return readVarint(buf, pos)[1];
  if (wire === 1) return pos + 8;
  if (wire === 2) {
    const [len, np] = readVarint(buf, pos);
    return np + len;
  }
  if (wire === 5) return pos + 4;
  return buf.length;
}

function parseMvtValue(buf, start, end) {
  let p = start;
  while (p < end) {
    const [tag, np] = readVarint(buf, p);
    p = np;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const [len, s] = readVarint(buf, p);
      return textDecoder.decode(buf.subarray(s, s + len));
    }
    if (field === 2 && wire === 5 && p + 4 <= end) {
      return new DataView(buf.buffer, buf.byteOffset + p, 4).getFloat32(0, true);
    }
    if (field === 3 && wire === 1 && p + 8 <= end) {
      return new DataView(buf.buffer, buf.byteOffset + p, 8).getFloat64(0, true);
    }
    if ((field === 4 || field === 5) && wire === 0) return readVarint(buf, p)[0];
    if (field === 6 && wire === 0) return zigzag(readVarint(buf, p)[0]);
    if (field === 7 && wire === 0) return Boolean(readVarint(buf, p)[0]);
    p = skipField(buf, p, wire);
  }
  return null;
}

async function maybeGunzip(bytes) {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream === 'undefined') return bytes;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  } catch {
    return bytes;
  }
}

async function getTileTemplate(fetchImpl, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && memTileTemplate && now - memTileTemplateAt < TPL_TTL_MS) {
    return memTileTemplate;
  }
  if (!forceRefresh) {
    const raw = safeStorageGet(TPL_CACHE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.tpl && typeof parsed.tpl === 'string' && now - Number(parsed.ts || 0) < TPL_TTL_MS) {
          memTileTemplate = parsed.tpl;
          memTileTemplateAt = Number(parsed.ts);
          return memTileTemplate;
        }
      } catch {}
    }
  } else {
    memTileTemplate = null;
    memTileTemplateAt = 0;
    safeStorageRemove(TPL_CACHE_KEY);
  }

  const res = await fetchImpl(TILEJSON_URL, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`TileJSON fetch failed (${res.status})`);
  const tj = await res.json();
  const tpl = Array.isArray(tj?.tiles) && typeof tj.tiles[0] === 'string' ? tj.tiles[0] : null;
  if (!tpl) throw new Error('TileJSON missing tiles template');
  memTileTemplate = tpl;
  memTileTemplateAt = now;
  safeStorageSet(TPL_CACHE_KEY, JSON.stringify({ tpl, ts: now }));
  return tpl;
}

// Decodes road & trail LineStrings with walking-preference weights from OpenFreeMap MVT
export function decodeRoadsFromMvt(bytes, tx, ty, z) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return [];
  const lines = [];
  let p = 0;

  while (p < bytes.length) {
    const [tag, np] = readVarint(bytes, p);
    p = np;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field !== 3 || wire !== 2) {
      p = skipField(bytes, p, wire);
      continue;
    }

    const [layerLen, layerStart] = readVarint(bytes, p);
    const layerEnd = Math.min(bytes.length, layerStart + layerLen);
    p = layerEnd;

    let lp = layerStart;
    let layerName = '';
    let extent = 4096;
    const keys = [];
    const values = [];
    const featureRanges = [];

    while (lp < layerEnd) {
      const [lt, lnp] = readVarint(bytes, lp);
      lp = lnp;
      const lf = lt >>> 3;
      const lw = lt & 7;
      if (lf === 1 && lw === 2) {
        const [sl, ss] = readVarint(bytes, lp);
        layerName = textDecoder.decode(bytes.subarray(ss, ss + sl));
        lp = ss + sl;
      } else if (lf === 2 && lw === 2) {
        const [fl, fs] = readVarint(bytes, lp);
        featureRanges.push([fs, Math.min(layerEnd, fs + fl)]);
        lp = fs + fl;
      } else if (lf === 3 && lw === 2) {
        const [kl, ks] = readVarint(bytes, lp);
        keys.push(textDecoder.decode(bytes.subarray(ks, ks + kl)));
        lp = ks + kl;
      } else if (lf === 4 && lw === 2) {
        const [vl, vs] = readVarint(bytes, lp);
        values.push(parseMvtValue(bytes, vs, Math.min(layerEnd, vs + vl)));
        lp = vs + vl;
      } else if (lf === 5 && lw === 0) {
        [extent, lp] = readVarint(bytes, lp);
      } else {
        lp = skipField(bytes, lp, lw);
      }
    }

    if (layerName !== 'transportation') continue;

    for (const [fs, fe] of featureRanges) {
      let fp = fs;
      let geomType = 0;
      const tags = [];
      const geom = [];
      while (fp < fe) {
        const [ft, fnp] = readVarint(bytes, fp);
        fp = fnp;
        const ff = ft >>> 3;
        const fw = ft & 7;
        if (ff === 2 && fw === 2) {
          const [tl, ts] = readVarint(bytes, fp);
          let tp = ts;
          const te = Math.min(fe, ts + tl);
          while (tp < te) {
            const [tv, tnp] = readVarint(bytes, tp);
            tags.push(tv);
            tp = tnp;
          }
          fp = te;
        } else if (ff === 3 && fw === 0) {
          [geomType, fp] = readVarint(bytes, fp);
        } else if (ff === 4 && fw === 2) {
          const [gl, gs] = readVarint(bytes, fp);
          let gp = gs;
          const ge = Math.min(fe, gs + gl);
          while (gp < ge) {
            const [gv, gnp] = readVarint(bytes, gp);
            geom.push(gv);
            gp = gnp;
          }
          fp = ge;
        } else {
          fp = skipField(bytes, fp, fw);
        }
      }

      if (geomType !== 2 || geom.length < 4) continue;

      let skip = false;
      let weight = 1.05;
      for (let i = 0; i + 1 < tags.length; i += 2) {
        const k = keys[tags[i]];
        if (k === 'class' || k === 'subclass') {
          const cls = String(values[tags[i + 1]] || '').toLowerCase();
          if (SKIP_TRANSPORT_CLASSES.has(cls)) {
            skip = true;
            break;
          }
          if (cls in CLASS_WEIGHT) weight = CLASS_WEIGHT[cls];
        }
      }
      if (skip) continue;

      let cx = 0;
      let cy = 0;
      let gi = 0;
      let cur = [];
      const ext = extent || 4096;
      while (gi < geom.length) {
        const cmdInt = geom[gi++];
        const cmd = cmdInt & 7;
        const count = cmdInt >>> 3;
        if (cmd === 1) {
          if (cur.length >= 2) lines.push({ pts: cur, weight });
          cur = [];
          for (let k = 0; k < count && gi + 1 < geom.length; k++) {
            cx += zigzag(geom[gi++]);
            cy += zigzag(geom[gi++]);
            cur.push(tilePxToLonLat(tx, ty, z, cx, cy, ext));
          }
        } else if (cmd === 2) {
          for (let k = 0; k < count && gi + 1 < geom.length; k++) {
            cx += zigzag(geom[gi++]);
            cy += zigzag(geom[gi++]);
            cur.push(tilePxToLonLat(tx, ty, z, cx, cy, ext));
          }
        } else {
          break;
        }
      }
      if (cur.length >= 2) lines.push({ pts: cur, weight });
    }
  }

  return lines;
}

class MinHeap {
  constructor() {
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  push(node, fScore) {
    const a = this.items;
    a.push([fScore, node]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      const tmp = a[p];
      a[p] = a[i];
      a[i] = tmp;
      i = p;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      const len = a.length;
      while (true) {
        let s = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < len && a[l][0] < a[s][0]) s = l;
        if (r < len && a[r][0] < a[s][0]) s = r;
        if (s === i) break;
        const tmp = a[i];
        a[i] = a[s];
        a[s] = tmp;
        i = s;
      }
    }
    return top;
  }
}

export function buildRoadGraph(lines, snapDeg = 0.0003) {
  const nodes = [];
  const adj = [];
  const cellToId = new Map();

  const getNode = (lng, lat) => {
    const gx = Math.round(lng / snapDeg);
    const gy = Math.round(lat / snapDeg);
    const key = `${gx},${gy}`;
    let id = cellToId.get(key);
    if (id === undefined) {
      id = nodes.length;
      cellToId.set(key, id);
      nodes.push([lng, lat]);
      adj.push([]);
    }
    return id;
  };

  const addUndirectedEdge = (a, b, weightMul) => {
    if (a === b) return;
    const d = haversineMeters(nodes[a][0], nodes[a][1], nodes[b][0], nodes[b][1]);
    if (d <= 0 || d > 5000) return;
    const cost = d * weightMul;
    const listA = adj[a];
    for (let i = 0; i < listA.length; i++) {
      if (listA[i][0] === b) {
        if (cost < listA[i][1]) listA[i][1] = cost;
        return;
      }
    }
    listA.push([b, cost]);
    adj[b].push([a, cost]);
  };

  for (const item of lines) {
    const pts = Array.isArray(item) ? item : item?.pts;
    const weightMul = Array.isArray(item) ? 1.0 : Number(item?.weight || 1.0);
    if (!Array.isArray(pts) || pts.length < 2) continue;
    let prev = getNode(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) {
      const x0 = pts[i - 1][0];
      const y0 = pts[i - 1][1];
      const x1 = pts[i][0];
      const y1 = pts[i][1];
      const segDeg = Math.hypot(x1 - x0, y1 - y0);
      const steps = Math.max(1, Math.min(48, Math.ceil(segDeg / snapDeg)));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const cur = getNode(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
        addUndirectedEdge(prev, cur, weightMul);
        prev = cur;
      }
    }
  }

  return { nodes, adj };
}

export function runAStarOnGraph(
  graph,
  startLngLat,
  goalLngLat,
  { startSeedRadiusM = 350, maxExpansions = 60000 } = {}
) {
  const { nodes, adj } = graph || {};
  if (!nodes?.length) return null;

  const [sLng, sLat] = startLngLat;
  const [gLng, gLat] = goalLngLat;
  const directM = haversineMeters(sLng, sLat, gLng, gLat);

  const startSeeds = [];
  let nearestStartId = 0;
  let nearestStartDist = Infinity;
  let goalId = 0;
  let nearestGoalDist = Infinity;

  for (let i = 0; i < nodes.length; i++) {
    const [nlng, nlat] = nodes[i];
    const ds = haversineMeters(sLng, sLat, nlng, nlat);
    if (ds < nearestStartDist) {
      nearestStartDist = ds;
      nearestStartId = i;
    }
    if (ds <= startSeedRadiusM) startSeeds.push([i, ds]);
    const dg = haversineMeters(gLng, gLat, nlng, nlat);
    if (dg < nearestGoalDist) {
      nearestGoalDist = dg;
      goalId = i;
    }
  }

  if (startSeeds.length === 0) startSeeds.push([nearestStartId, nearestStartDist]);

  const gScore = new Float64Array(nodes.length).fill(Infinity);
  const cameFrom = new Int32Array(nodes.length).fill(-1);
  const closed = new Uint8Array(nodes.length);
  const open = new MinHeap();

  for (const [sid, ds] of startSeeds) {
    if (ds < gScore[sid]) {
      gScore[sid] = ds;
      const h = haversineMeters(nodes[sid][0], nodes[sid][1], gLng, gLat) * 0.9;
      open.push(sid, ds + h);
    }
  }

  const goalTolM = Math.max(120, nearestGoalDist + 90);
  let visited = 0;
  let closestId = startSeeds[0][0];
  let closestDist = Infinity;
  let reached = false;

  while (open.size > 0 && visited < maxExpansions) {
    const [, u] = open.pop();
    if (closed[u]) continue;
    closed[u] = 1;
    visited += 1;

    const hNow = haversineMeters(nodes[u][0], nodes[u][1], gLng, gLat);
    if (hNow < closestDist) {
      closestDist = hNow;
      closestId = u;
    }
    if (u === goalId || hNow <= goalTolM) {
      reached = true;
      closestId = u;
      closestDist = hNow;
      break;
    }

    const gu = gScore[u];
    const neighbors = adj[u];
    for (let i = 0; i < neighbors.length; i++) {
      const v = neighbors[i][0];
      if (closed[v]) continue;
      const tentative = gu + neighbors[i][1];
      if (tentative < gScore[v]) {
        gScore[v] = tentative;
        cameFrom[v] = u;
        const hv = haversineMeters(nodes[v][0], nodes[v][1], gLng, gLat) * 0.9;
        open.push(v, tentative + hv);
      }
    }
  }

  const coords = [];
  for (let cur = closestId; cur !== -1; cur = cameFrom[cur]) {
    coords.push(nodes[cur]);
  }
  coords.reverse();
  if (coords.length < 2) return null;

  const res = buildRouteResult(coords, startLngLat, goalLngLat, { algorithm: 'A*' });
  if (!res) return null;
  return {
    ...res,
    reached: reached || res.reached,
    visitedNodes: visited,
    totalNodes: nodes.length,
  };
}

function buildCorridorTiles(startLngLat, goalLngLat, directM) {
  const [sLng, sLat] = startLngLat;
  const [gLng, gLat] = goalLngLat;

  // Finer snapping (~24-38m instead of 83m) prevents parallel roads & overpasses from fusing
  let z = directM <= 7000 ? 13 : directM <= 18000 ? 12 : 11;
  let snapDeg = z === 13 ? 0.00022 : z === 12 ? 0.00038 : 0.00075;

  const computeGrid = (zoom) => {
    const n = 1 << zoom;
    const spanDeg = Math.hypot(gLng - sLng, gLat - sLat);
    const pad = Math.min(0.05, Math.max(0.015, spanDeg * 0.16));
    const minLat = Math.max(-85, Math.min(sLat, gLat) - pad);
    const maxLat = Math.min(85, Math.max(sLat, gLat) + pad);
    const minLng = Math.min(sLng, gLng) - pad;
    const maxLng = Math.max(sLng, gLng) + pad;

    const topLeft = lonLatToTile(minLng, maxLat, zoom);
    const botRight = lonLatToTile(maxLng, minLat, zoom);
    const tiles = [];
    for (let y = topLeft.y; y <= botRight.y; y++) {
      if (y < 0 || y >= n) continue;
      let x = topLeft.x;
      for (let guard = 0; guard < 12; guard++) {
        tiles.push({ x, y, z: zoom });
        if (x === botRight.x) break;
        x = (x + 1) % n;
      }
    }
    return tiles;
  };

  let tiles = computeGrid(z);
  while (tiles.length > 16 && z > 11) {
    z -= 1;
    snapDeg = z === 12 ? 0.00038 : 0.00075;
    tiles = computeGrid(z);
  }

  return { tiles, z, snapDeg };
}

async function fetchRoadTiles(tpl, tiles, fetchImpl, signal) {
  let staleTemplate = false;
  const lines = [];
  const now = Date.now();

  await Promise.all(
    tiles.map(async ({ x, y, z }) => {
      const cacheKey = `${z}/${x}/${y}`;
      const cached = decodedTileCache.get(cacheKey);
      if (cached && now - cached.ts < TILE_CACHE_TTL_MS) {
        for (let i = 0; i < cached.lines.length; i++) lines.push(cached.lines[i]);
        return;
      }

      const url = tpl
        .replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));
      try {
        const res = await fetchImpl(url, signal ? { signal } : undefined);
        if (res.status === 404 || res.status === 410) {
          staleTemplate = true;
          return;
        }
        if (!res.ok) return;
        const raw = new Uint8Array(await res.arrayBuffer());
        const bytes = await maybeGunzip(raw);
        const decoded = decodeRoadsFromMvt(bytes, x, y, z);
        decodedTileCache.set(cacheKey, { lines: decoded, ts: now });
        if (decodedTileCache.size > 120) decodedTileCache.clear();
        for (let i = 0; i < decoded.length; i++) lines.push(decoded[i]);
      } catch {}
    })
  );
  return { lines, staleTemplate };
}

export async function findClosestRouteAStar(
  startLngLat,
  goalLngLat,
  {
    fetchImpl = globalThis.fetch,
    signal = undefined,
    skipApi = false,
    useCache = true,
    useSharedCache = true,
  } = {}
) {
  if (!Array.isArray(startLngLat) || !Array.isArray(goalLngLat)) return null;
  const [sLng, sLat] = startLngLat;
  const [gLng, gLat] = goalLngLat;
  if (![sLng, sLat, gLng, gLat].every(Number.isFinite)) return null;
  if (typeof fetchImpl !== 'function') return null;

  const directM = haversineMeters(sLng, sLat, gLng, gLat);
  if (directM < 30) {
    return {
      coords: [startLngLat, goalLngLat],
      roadM: directM,
      distanceM: directM,
      directM,
      startGapM: 0,
      endGapM: 0,
      durationS: Math.max(15, Math.round(directM / 1.25)),
      reached: true,
      algorithm: 'direct',
    };
  }

  // 0 ms local cache hit for repeat / pre-warmed routes
  if (!skipApi && useCache) {
    const localCached = readLocalRouteCache(startLngLat, goalLngLat);
    const hydrated = hydrateCachedRoute(localCached, startLngLat, goalLngLat, 'Local-Cache');
    if (hydrated) return hydrated;
  }

  // Primary: Race Supabase Shared Cache + Valhalla Pedestrian + OSRM Foot in parallel
  if (!skipApi) {
    const apiRoute = await fetchFastPedestrianApiRoute(startLngLat, goalLngLat, fetchImpl, signal, {
      useSharedCache,
    });
    if (apiRoute) return apiRoute;
  }

  // Fallback: Walking-weighted Rust WASM Bidirectional A* over OpenFreeMap vector tiles
  const wasmReady = initGeoWasm().catch(() => null);
  let tpl;
  try {
    tpl = await getTileTemplate(fetchImpl);
  } catch {
    return null;
  }

  const { tiles, snapDeg } = buildCorridorTiles(startLngLat, goalLngLat, directM);
  let res = await fetchRoadTiles(tpl, tiles, fetchImpl, signal);

  if (res.staleTemplate && res.lines.length === 0) {
    try {
      tpl = await getTileTemplate(fetchImpl, { forceRefresh: true });
      res = await fetchRoadTiles(tpl, tiles, fetchImpl, signal);
    } catch {
      return null;
    }
  }

  if (!res.lines.length) return null;

  await wasmReady;
  const wasmRes = routeBidirAStarWasm(res.lines, snapDeg, startLngLat, goalLngLat);
  if (wasmRes?.coords?.length >= 2) {
    const built = buildRouteResult(wasmRes.coords, startLngLat, goalLngLat, {
      algorithm: 'Rust-A*',
    });
    if (built) {
      const finalRoute = {
        ...built,
        reached: wasmRes.reached || built.reached,
        visitedNodes: wasmRes.visitedNodes,
        totalNodes: wasmRes.totalNodes,
      };
      if (useCache) {
        const compact = toCompactRoute(finalRoute);
        if (compact) writeLocalRouteCache(startLngLat, goalLngLat, compact);
      }
      return finalRoute;
    }
  }

  // Pure JS fallback if WebAssembly is unsupported
  const graph = buildRoadGraph(res.lines, snapDeg);
  return runAStarOnGraph(graph, startLngLat, goalLngLat);
}
