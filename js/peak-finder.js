// bibo.run — Zero-dependency Highest Peak in Area finder
// Queries OpenFreeMap's existing planet vector tiles (`mountain_peak` layer) directly
// without adding terrain/elevation map overlays or external rate-limited APIs.

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const TPL_CACHE_KEY = 'bibo_ofm_tile_tpl_v1';
const PEAK_CACHE_KEY = 'bibo_area_peak_v1';
const TPL_TTL_MS = 12 * 60 * 60 * 1000;
const PEAK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEAK_CACHE_ENTRIES = 12;

const textDecoder = new TextDecoder('utf-8');
let memTileTemplate = null;
let memTileTemplateAt = 0;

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

export function haversineMeters(lng1, lat1, lng2, lat2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

export function lonLatToTile(lng, lat, z) {
  const n = 1 << z;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const x = Math.floor(((lng + 180) / 360) * n);
  const rad = (clampedLat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n
  );
  return {
    x: ((x % n) + n) % n,
    y: Math.max(0, Math.min(n - 1, y)),
  };
}

export function tilePxToLonLat(tx, ty, z, px, py, extent = 4096) {
  const n = 1 << z;
  const lng = ((tx + px / extent) / n) * 360 - 180;
  const mercY = Math.PI * (1 - (2 * (ty + py / extent)) / n);
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(mercY) - Math.exp(-mercY)));
  return [lng, lat];
}

export function tilesCoveringRadius(lng, lat, radiusKm, z, maxTiles = 9) {
  const n = 1 << z;
  const center = lonLatToTile(lng, lat, z);
  const dLat = radiusKm / 111.32;
  const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
  const dLng = Math.min(179, radiusKm / (111.32 * cosLat));

  const minY = lonLatToTile(lng, Math.min(85, lat + dLat), z).y;
  const maxY = lonLatToTile(lng, Math.max(-85, lat - dLat), z).y;
  const rawMinX = Math.floor(((lng - dLng + 180) / 360) * n);
  const rawMaxX = Math.floor(((lng + dLng + 180) / 360) * n);

  const spanX = rawMaxX - rawMinX + 1;
  const spanY = maxY - minY + 1;
  const out = [];

  if (spanX * spanY > maxTiles || spanX > 3 || spanY > 3) {
    for (let dy = -1; dy <= 1; dy++) {
      const ty = center.y + dy;
      if (ty < 0 || ty >= n) continue;
      for (let dx = -1; dx <= 1; dx++) {
        out.push({ x: (((center.x + dx) % n) + n) % n, y: ty, z });
      }
    }
    return out;
  }

  for (let ty = minY; ty <= maxY; ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let rx = rawMinX; rx <= rawMaxX; rx++) {
      out.push({ x: ((rx % n) + n) % n, y: ty, z });
    }
  }
  return out;
}

// Minimal MVT (Mapbox Vector Tile v2) protobuf decoder — extracts ONLY `mountain_peak` points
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
    if ((field === 4 || field === 5) && wire === 0) {
      return readVarint(buf, p)[0];
    }
    if (field === 6 && wire === 0) {
      return zigzag(readVarint(buf, p)[0]);
    }
    if (field === 7 && wire === 0) {
      return Boolean(readVarint(buf, p)[0]);
    }
    p = skipField(buf, p, wire);
  }
  return null;
}

function extractPeakName(props) {
  const direct = [
    props['name:en'],
    props.name_en,
    props.name,
    props.name_int,
    props['name:latin'],
  ];
  for (const cand of direct) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  for (const key of Object.keys(props)) {
    if ((key.startsWith('name:') || key.startsWith('name_')) && typeof props[key] === 'string') {
      const trimmed = props[key].trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function extractElevationM(props) {
  const rawEle = props.ele;
  if (rawEle !== undefined && rawEle !== null && rawEle !== '') {
    const n = Number(rawEle);
    if (Number.isFinite(n) && n > -500 && n <= 9000) return Math.round(n);
  }
  const rawFt = props.ele_ft;
  if (rawFt !== undefined && rawFt !== null && rawFt !== '') {
    const ft = Number(rawFt);
    if (Number.isFinite(ft)) {
      const m = Math.round(ft * 0.3048);
      if (m > -500 && m <= 9000) return m;
    }
  }
  return null;
}

export function decodeMountainPeaksFromMvt(bytes, tx, ty, z) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return [];
  const peaks = [];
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

    if (layerName !== 'mountain_peak') continue;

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

      // Only Point features (GeomType.POINT === 1) with MoveTo command
      if (geomType !== 1 || geom.length < 3 || (geom[0] & 7) !== 1) continue;

      const props = {};
      for (let i = 0; i + 1 < tags.length; i += 2) {
        const k = keys[tags[i]];
        if (k !== undefined) props[k] = values[tags[i + 1]];
      }

      // Skip mountain passes / saddles — only keep actual peaks & volcanoes
      const cls = typeof props.class === 'string' ? props.class.toLowerCase() : '';
      if (cls && cls !== 'peak' && cls !== 'volcano') continue;

      const ele = extractElevationM(props);
      if (ele === null) continue;

      const px = zigzag(geom[1]);
      const py = zigzag(geom[2]);
      const [lng, lat] = tilePxToLonLat(tx, ty, z, px, py, extent || 4096);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;

      peaks.push({
        name: extractPeakName(props),
        ele,
        lng,
        lat,
        peakClass: cls || 'peak',
      });
    }
  }

  return peaks;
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

export function selectHighestPeak(candidates, lng, lat, radiusKm) {
  const maxDistM = radiusKm * 1000;
  let best = null;

  for (const pk of candidates) {
    if (!pk || !Number.isFinite(pk.ele) || !Number.isFinite(pk.lng) || !Number.isFinite(pk.lat)) continue;
    const distM = haversineMeters(lng, lat, pk.lng, pk.lat);
    if (distM > maxDistM) continue;

    if (!best) {
      best = { ...pk, distM };
      continue;
    }

    const eleDiff = pk.ele - best.ele;
    if (eleDiff > 1) {
      best = { ...pk, distM };
    } else if (Math.abs(eleDiff) <= 1) {
      // On exact tie (or 1m rounding difference), prefer a named peak over unnamed spot elevation,
      // then higher exact elevation, then closer distance.
      const pkNamed = Boolean(pk.name);
      const bestNamed = Boolean(best.name);
      if (pkNamed !== bestNamed) {
        if (pkNamed) best = { ...pk, distM };
      } else if (pk.ele > best.ele || (pk.ele === best.ele && distM < best.distM)) {
        best = { ...pk, distM };
      }
    }
  }

  return best;
}

function peakCellKey(lng, lat) {
  return `${Math.round(lat * 20)},${Math.round(lng * 20)}`;
}

function readCachedPeak(lng, lat) {
  const raw = safeStorageGet(PEAK_CACHE_KEY);
  if (!raw) return undefined;
  try {
    const map = JSON.parse(raw);
    const entry = map?.[peakCellKey(lng, lat)];
    if (!entry || Date.now() - Number(entry.ts || 0) > PEAK_TTL_MS) return undefined;
    if (!entry.peak) return null;
    const pk = entry.peak;
    return {
      ...pk,
      distM: haversineMeters(lng, lat, pk.lng, pk.lat),
    };
  } catch {
    return undefined;
  }
}

function writeCachedPeak(lng, lat, peak) {
  try {
    const raw = safeStorageGet(PEAK_CACHE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const key = peakCellKey(lng, lat);
    map[key] = {
      ts: Date.now(),
      peak: peak
        ? {
            name: peak.name || '',
            ele: peak.ele,
            lng: peak.lng,
            lat: peak.lat,
            peakClass: peak.peakClass || 'peak',
            radiusKm: peak.radiusKm || 50,
          }
        : null,
    };
    const keys = Object.keys(map);
    if (keys.length > MAX_PEAK_CACHE_ENTRIES) {
      keys.sort((a, b) => Number(map[a]?.ts || 0) - Number(map[b]?.ts || 0));
      for (const oldKey of keys.slice(0, keys.length - MAX_PEAK_CACHE_ENTRIES)) {
        delete map[oldKey];
      }
    }
    safeStorageSet(PEAK_CACHE_KEY, JSON.stringify(map));
  } catch {}
}

async function fetchPeaksForTiles(tpl, tiles, fetchImpl, signal) {
  let staleTemplate = false;
  let okCount = 0;
  const all = [];
  await Promise.all(
    tiles.map(async ({ x, y, z }) => {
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
        okCount += 1;
        const raw = new Uint8Array(await res.arrayBuffer());
        const bytes = await maybeGunzip(raw);
        const decoded = decodeMountainPeaksFromMvt(bytes, x, y, z);
        for (const pk of decoded) all.push(pk);
      } catch {}
    })
  );
  return { peaks: all, staleTemplate, okCount };
}

export async function findHighestPeakInArea(
  lng,
  lat,
  {
    radiusKm = 50,
    fallbackRadiusKm = 100,
    fetchImpl = globalThis.fetch,
    useCache = true,
    signal = undefined,
  } = {}
) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (typeof fetchImpl !== 'function') return null;

  if (useCache) {
    const cached = readCachedPeak(lng, lat);
    if (cached !== undefined) return cached;
  }

  let tpl;
  try {
    tpl = await getTileTemplate(fetchImpl);
  } catch {
    return null;
  }

  // Primary search at z=9 within radiusKm (typically 2-4 tiles, ~150-350ms)
  const primaryTiles = tilesCoveringRadius(lng, lat, radiusKm, 9, 9);
  let res = await fetchPeaksForTiles(tpl, primaryTiles, fetchImpl, signal);

  // Self-heal once if OpenFreeMap rotated its weekly planet snapshot path
  if (res.staleTemplate && res.peaks.length === 0) {
    try {
      tpl = await getTileTemplate(fetchImpl, { forceRefresh: true });
      res = await fetchPeaksForTiles(tpl, primaryTiles, fetchImpl, signal);
    } catch {
      return null;
    }
  }

  let best = selectHighestPeak(res.peaks, lng, lat, radiusKm);
  if (best) {
    const result = { ...best, radiusKm };
    if (useCache) writeCachedPeak(lng, lat, result);
    return result;
  }

  // Fallback for very flat plains: check wider radius on z=8 tiles
  let totalOk = res.okCount;
  if (fallbackRadiusKm > radiusKm) {
    const widerTiles = tilesCoveringRadius(lng, lat, fallbackRadiusKm, 8, 9);
    const widerRes = await fetchPeaksForTiles(tpl, widerTiles, fetchImpl, signal);
    totalOk += widerRes.okCount;
    best = selectHighestPeak(widerRes.peaks, lng, lat, fallbackRadiusKm);
    if (best) {
      const result = { ...best, radiusKm: fallbackRadiusKm };
      if (useCache) writeCachedPeak(lng, lat, result);
      return result;
    }
  }

  if (useCache && totalOk > 0) writeCachedPeak(lng, lat, null);
  return null;
}

export function formatElevationM(ele) {
  if (!Number.isFinite(ele)) return '';
  return `${Math.round(ele).toLocaleString('en-US')} m`;
}

export function formatPeakDistance(distM) {
  if (!Number.isFinite(distM)) return '';
  return distM < 1000 ? `${Math.round(distM)} m` : `${(distM / 1000).toFixed(1)} km`;
}
