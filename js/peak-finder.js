// bibo.run — Zero-dependency Hybrid Highest Peak in Area finder
// Combines AWS Terrarium global elevation tiles (true physical highest peak everywhere,
// 2-stage coarse z8 -> pinpoint z12 with 3x3 spike/sea-level-wrap filtering) with
// OpenFreeMap planet vector tiles (`mountain_peak` & nearby `place` names).
// No terrain/elevation overlays are added to the map; strictly finds the area's highest peak.

import { initGeoWasm, scanTerrariumTileWasm } from './geo-wasm.js?v=116';
import {
  getSharedGeoCache,
  makeSharedPeakKey,
  putSharedGeoCache,
} from './geo-cache.js?v=116';

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const TERRARIUM_URL_TPL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const TPL_CACHE_KEY = 'bibo_ofm_tile_tpl_v1';
const PEAK_CACHE_KEY = 'bibo_area_peak_v4';
const TPL_TTL_MS = 12 * 60 * 60 * 1000;
const PEAK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEAK_CACHE_ENTRIES = 12;

try {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem('bibo_area_peak_v1');
    localStorage.removeItem('bibo_area_peak_v2');
    localStorage.removeItem('bibo_area_peak_v3');
  }
} catch {}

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

// --- AWS Terrarium RGB Elevation Decoding & Spike-Resistant Scanner ---
export function decodeTerrariumElevation(r, g, b) {
  return r * 256 + g + b / 256 - 32768;
}

// Scans a decoded Terrarium RGBA/RGB grid, rejecting single-pixel SRTM spikes and
// Terrarium R=127/128 sea-level wrap artifacts (+256m) via 3x3 neighbor support.
export function scanTerrariumTile(
  rgba,
  width,
  height,
  tx,
  ty,
  z,
  originLng,
  originLat,
  maxDistM,
  { bpp = 4, maxSpikeJumpM = 80, minSupportNeighbors = 3, collectBuckets = null, bucketScale = 20 } = {}
) {
  if (!rgba || width <= 0 || height <= 0) return null;

  // Fast path: Rust WASM elevation scanner (~4x faster, row-lat precompute + bbox pruning)
  if (!collectBuckets) {
    const wasmBest = scanTerrariumTileWasm(
      rgba,
      width,
      height,
      tx,
      ty,
      z,
      originLng,
      originLat,
      maxDistM,
      { bpp, maxSpikeJumpM, minSupportNeighbors }
    );
    if (wasmBest !== undefined) return wasmBest;
  }

  const grid = new Float32Array(width * height);
  for (let i = 0, p = 0; i < grid.length; i++, p += bpp) {
    grid[i] = decodeTerrariumElevation(rgba[p], rgba[p + 1], rgba[p + 2]);
  }

  let best = null;
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const ele = grid[py * width + px];
      if (ele <= 1 || ele > 8900) continue;
      if (!collectBuckets && best && ele <= best.ele) continue;

      // 3x3 neighborhood consistency check: real terrain summits have sloping neighbors,
      // whereas Terrarium 0m coastline wrap glitches (+256m) or radar spikes jump abruptly.
      let support = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= height) continue;
        const rowOff = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = px + dx;
          if (nx < 0 || nx >= width) continue;
          if (ele - grid[rowOff + nx] <= maxSpikeJumpM) support++;
        }
      }
      if (support < minSupportNeighbors) continue;

      const [plng, plat] = tilePxToLonLat(tx, ty, z, px + 0.5, py + 0.5, width);
      const distM = haversineMeters(originLng, originLat, plng, plat);
      if (distM > maxDistM) continue;

      if (collectBuckets) {
        const ck = `${Math.round(plat * bucketScale)},${Math.round(plng * bucketScale)}`;
        const prev = collectBuckets.get(ck);
        if (!prev || ele > prev.ele) {
          collectBuckets.set(ck, { ele, lng: plng, lat: plat, distM });
        }
      }
      if (!best || ele > best.ele) {
        best = { ele, lng: plng, lat: plat, distM };
      }
    }
  }
  return best;
}

async function decodePngInBrowser(res) {
  if (typeof res.blob !== 'function') return null;
  const blob = await res.blob();

  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    try {
      const w = bmp.width;
      const h = bmp.height;
      let ctx = null;
      if (typeof OffscreenCanvas !== 'undefined') {
        const c = new OffscreenCanvas(w, h);
        ctx = c.getContext('2d', { willReadFrequently: true });
      } else if (typeof document !== 'undefined') {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        ctx = c.getContext('2d', { willReadFrequently: true });
      }
      if (!ctx) return null;
      ctx.drawImage(bmp, 0, 0);
      const imgData = ctx.getImageData(0, 0, w, h);
      return { width: w, height: h, data: imgData.data, bpp: 4 };
    } finally {
      bmp.close?.();
    }
  }

  if (typeof document !== 'undefined' && typeof Image !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = objUrl;
      });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, c.width, c.height);
      return { width: c.width, height: c.height, data: imgData.data, bpp: 4 };
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  return null;
}

async function findHighestTerrariumPeak(
  lng,
  lat,
  radiusKm,
  { fetchImpl, decodePngImpl, signal, extraSeedPoints = [] } = {}
) {
  await initGeoWasm().catch(() => null);
  const decodePng = decodePngImpl || decodePngInBrowser;
  const maxDistM = radiusKm * 1000;

  // Fast single-stage native z=12 (~30m/px) scan for local radii (<= 10 km, typically 4-6 tiles!)
  if (radiusKm <= 10) {
    const z12Tiles = tilesCoveringRadius(lng, lat, radiusKm, 12, 9);
    let best = null;
    let okCount = 0;
    await Promise.all(
      z12Tiles.map(async ({ x, y, z }) => {
        const url = TERRARIUM_URL_TPL
          .replace('{z}', String(z))
          .replace('{x}', String(x))
          .replace('{y}', String(y));
        try {
          const res = await fetchImpl(url, signal ? { signal } : undefined);
          if (!res.ok) return;
          const decoded = await decodePng(res);
          if (!decoded?.data) return;
          okCount += 1;
          const tileBest = scanTerrariumTile(
            decoded.data,
            decoded.width,
            decoded.height,
            x,
            y,
            z,
            lng,
            lat,
            maxDistM,
            {
              bpp: decoded.bpp || 4,
              maxSpikeJumpM: 65,
              minSupportNeighbors: 3,
            }
          );
          if (tileBest && (!best || tileBest.ele > best.ele)) {
            best = tileBest;
          }
        } catch {}
      })
    );
    if (!best || !Number.isFinite(best.ele) || best.ele <= 1) {
      return { peak: null, okCount };
    }
    return {
      peak: {
        name: '',
        ele: Math.round(best.ele),
        lng: best.lng,
        lat: best.lat,
        distM: best.distM ?? haversineMeters(lng, lat, best.lng, best.lat),
        peakClass: 'peak',
        source: 'terrarium',
      },
      okCount,
    };
  }

  const coarseTiles = tilesCoveringRadius(lng, lat, radiusKm, 8, 9);
  const buckets = new Map();
  let okCount = 0;

  await Promise.all(
    coarseTiles.map(async ({ x, y, z }) => {
      const url = TERRARIUM_URL_TPL
        .replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));
      try {
        const res = await fetchImpl(url, signal ? { signal } : undefined);
        if (!res.ok) return;
        const decoded = await decodePng(res);
        if (!decoded?.data) return;
        okCount += 1;
        scanTerrariumTile(
          decoded.data,
          decoded.width,
          decoded.height,
          x,
          y,
          z,
          lng,
          lat,
          maxDistM,
          {
            bpp: decoded.bpp || 4,
            maxSpikeJumpM: 160,
            minSupportNeighbors: 2,
            collectBuckets: buckets,
          }
        );
      } catch {}
    })
  );

  // Pick top 3 spatially distinct coarse peaks (>6km apart) for pinpoint z12 (~30m) refinement
  const ranked = Array.from(buckets.values()).sort((a, b) => b.ele - a.ele);
  const seeds = [];
  for (const cand of ranked) {
    if (seeds.every((s) => haversineMeters(s.lng, s.lat, cand.lng, cand.lat) > 6000)) {
      seeds.push(cand);
      if (seeds.length >= 3) break;
    }
  }
  for (const pt of extraSeedPoints) {
    if (pt && Number.isFinite(pt.lng) && Number.isFinite(pt.lat)) {
      seeds.push({ lng: pt.lng, lat: pt.lat, ele: pt.ele || 0 });
    }
  }
  if (!seeds.length) return { peak: null, okCount };

  // Stage 2: Refine candidate summits at z=12 (~30m/px) — ONLY trust z12-verified heights
  const uniqueZ12 = new Map();
  for (const s of seeds) {
    const t = lonLatToTile(s.lng, s.lat, 12);
    const key = `${t.x},${t.y}`;
    if (!uniqueZ12.has(key)) uniqueZ12.set(key, { x: t.x, y: t.y, z: 12 });
  }

  let verifiedBest = null;
  let refinedOk = 0;
  await Promise.all(
    Array.from(uniqueZ12.values()).map(async ({ x, y, z }) => {
      const url = TERRARIUM_URL_TPL
        .replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));
      try {
        const res = await fetchImpl(url, signal ? { signal } : undefined);
        if (!res.ok) return;
        const decoded = await decodePng(res);
        if (!decoded?.data) return;
        refinedOk += 1;
        const tileBest = scanTerrariumTile(
          decoded.data,
          decoded.width,
          decoded.height,
          x,
          y,
          z,
          lng,
          lat,
          maxDistM,
          {
            bpp: decoded.bpp || 4,
            maxSpikeJumpM: 75,
            minSupportNeighbors: 3,
          }
        );
        if (tileBest && (!verifiedBest || tileBest.ele > verifiedBest.ele)) {
          verifiedBest = tileBest;
        }
      } catch {}
    })
  );

  // Fall back to coarse z8 winner only if all z12 requests failed
  const winner = verifiedBest || (refinedOk === 0 ? seeds[0] : null);
  if (!winner || !Number.isFinite(winner.ele) || winner.ele <= 1) {
    return { peak: null, okCount: okCount + refinedOk };
  }
  return {
    peak: {
      name: '',
      ele: Math.round(winner.ele),
      lng: winner.lng,
      lat: winner.lat,
      distM: winner.distM ?? haversineMeters(lng, lat, winner.lng, winner.lat),
      peakClass: 'peak',
      source: 'terrarium',
    },
    okCount: okCount + refinedOk,
  };
}

// --- Minimal MVT (Mapbox Vector Tile v2) Protobuf Decoder for OpenFreeMap ---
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

function decodePointLayersFromMvt(bytes, tx, ty, z, allowedLayers) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return [];
  const out = [];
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

    if (!allowedLayers.has(layerName)) continue;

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

      if (geomType !== 1 || geom.length < 3 || (geom[0] & 7) !== 1) continue;

      const props = {};
      for (let i = 0; i + 1 < tags.length; i += 2) {
        const k = keys[tags[i]];
        if (k !== undefined) props[k] = values[tags[i + 1]];
      }

      const px = zigzag(geom[1]);
      const py = zigzag(geom[2]);
      const [lng, lat] = tilePxToLonLat(tx, ty, z, px, py, extent || 4096);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;

      out.push({ layer: layerName, props, lng, lat });
    }
  }

  return out;
}

const PEAK_ONLY_LAYERS = new Set(['mountain_peak']);
const LABEL_LAYERS = new Set(['mountain_peak', 'place', 'park']);

export function decodeMountainPeaksFromMvt(bytes, tx, ty, z) {
  const raw = decodePointLayersFromMvt(bytes, tx, ty, z, PEAK_ONLY_LAYERS);
  const peaks = [];
  for (const item of raw) {
    const cls = typeof item.props.class === 'string' ? item.props.class.toLowerCase() : '';
    if (cls && cls !== 'peak' && cls !== 'volcano') continue;
    const ele = extractElevationM(item.props);
    if (ele === null) continue;
    peaks.push({
      name: extractPeakName(item.props),
      ele,
      lng: item.lng,
      lat: item.lat,
      peakClass: cls || 'peak',
    });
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

async function resolveLabelNearSummit(tpl, summitLng, summitLat, fetchImpl, signal, radiusKm = 5) {
  if (!tpl) return '';
  const t = lonLatToTile(summitLng, summitLat, 12);
  const url = tpl
    .replace('{z}', '12')
    .replace('{x}', String(t.x))
    .replace('{y}', String(t.y));
  const peakMaxM = radiusKm <= 10 ? 1200 : 2500;
  const placeMaxM = radiusKm <= 10 ? 2200 : 4000;
  try {
    const res = await fetchImpl(url, signal ? { signal } : undefined);
    if (!res.ok) return '';
    const raw = new Uint8Array(await res.arrayBuffer());
    const bytes = await maybeGunzip(raw);
    const items = decodePointLayersFromMvt(bytes, t.x, t.y, 12, LABEL_LAYERS);

    let bestPeak = null;
    let bestPlace = null;
    for (const item of items) {
      const name = extractPeakName(item.props);
      if (!name) continue;
      const d = haversineMeters(summitLng, summitLat, item.lng, item.lat);
      if (item.layer === 'mountain_peak') {
        const cls = typeof item.props.class === 'string' ? item.props.class.toLowerCase() : '';
        if (cls && cls !== 'peak' && cls !== 'volcano') continue;
        if (d <= peakMaxM && (!bestPeak || d < bestPeak.d)) {
          bestPeak = { name, d };
        }
      } else if (item.layer === 'place' || item.layer === 'park') {
        const cls = typeof item.props.class === 'string' ? item.props.class.toLowerCase() : '';
        if (cls === 'country' || cls === 'state' || cls === 'province' || cls === 'continent') continue;
        if (d <= placeMaxM && (!bestPlace || d < bestPlace.d)) {
          bestPlace = { name, d };
        }
      }
    }
    if (bestPeak) return bestPeak.name;
    if (bestPlace) return `Near ${bestPlace.name}`;
  } catch {}
  return '';
}

function peakCellKey(lng, lat, radiusKm = 5) {
  const scale = radiusKm <= 10 ? 100 : 20;
  return `${radiusKm}:${Math.round(lat * scale)},${Math.round(lng * scale)}`;
}

export function readCachedPeak(lng, lat, radiusKm = 5) {
  const raw = safeStorageGet(PEAK_CACHE_KEY);
  if (!raw) return undefined;
  try {
    const map = JSON.parse(raw);
    const entry = map?.[peakCellKey(lng, lat, radiusKm)];
    if (!entry || Date.now() - Number(entry.ts || 0) > PEAK_TTL_MS) return undefined;
    if (!entry.peak) return null;
    const pk = entry.peak;
    const distM = haversineMeters(lng, lat, pk.lng, pk.lat);
    // Strict invariant: never return a cached peak that drifted outside radiusKm from live GPS
    if (distM > radiusKm * 1000) return undefined;
    return {
      ...pk,
      distM,
    };
  } catch {
    return undefined;
  }
}

export function writeCachedPeak(lng, lat, peak, radiusKm = 5) {
  try {
    const raw = safeStorageGet(PEAK_CACHE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const key = peakCellKey(lng, lat, radiusKm);
    map[key] = {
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

async function fetchOsmPeaks(lng, lat, radiusKm, { fetchImpl, signal } = {}) {
  let tpl = null;
  try {
    tpl = await getTileTemplate(fetchImpl);
  } catch {
    return { tpl: null, peaks: [], okCount: 0 };
  }
  const zoom = radiusKm <= 10 ? 12 : 9;
  const primaryTiles = tilesCoveringRadius(lng, lat, radiusKm, zoom, 9);
  let res = await fetchPeaksForTiles(tpl, primaryTiles, fetchImpl, signal);
  if (res.staleTemplate && res.peaks.length === 0) {
    try {
      tpl = await getTileTemplate(fetchImpl, { forceRefresh: true });
      res = await fetchPeaksForTiles(tpl, primaryTiles, fetchImpl, signal);
    } catch {
      return { tpl: null, peaks: [], okCount: 0 };
    }
  }
  return { tpl, peaks: res.peaks, okCount: res.okCount };
}

export function reconcileDemAndOsmPeak(demPeak, osmPeaks, lng, lat, radiusKm) {
  const osmBest = selectHighestPeak(osmPeaks || [], lng, lat, radiusKm);
  if (!demPeak) {
    return osmBest ? { ...osmBest, source: 'osm' } : null;
  }
  if (!osmBest) {
    return { ...demPeak, source: 'terrarium' };
  }

  // 1) Find highest named OSM peak near the physical Terrarium summit
  const matchDistM = Math.min(3500, Math.max(1000, radiusKm * 200));
  const matchEleDiffM = radiusKm <= 10 ? 30 : 45;
  let matchedNamed = null;
  for (const pk of osmPeaks) {
    if (!pk?.name || !Number.isFinite(pk.ele)) continue;
    const distToUser = haversineMeters(lng, lat, pk.lng, pk.lat);
    if (distToUser > radiusKm * 1000) continue;
    const distToDem = haversineMeters(demPeak.lng, demPeak.lat, pk.lng, pk.lat);
    if (distToDem <= matchDistM && Math.abs(pk.ele - demPeak.ele) <= matchEleDiffM) {
      if (!matchedNamed || pk.ele > matchedNamed.ele) {
        matchedNamed = { ...pk, distM: distToUser };
      }
    }
  }
  if (matchedNamed) {
    return {
      ...matchedNamed,
      source: 'hybrid',
    };
  }

  // 2) If the overall highest named OSM peak is within 10m of DEM summit (e.g. SRTM cell averaging),
  // prefer the named official summit!
  if (osmBest.name && osmBest.ele >= demPeak.ele - 10) {
    return {
      ...osmBest,
      source: 'hybrid',
    };
  }

  // 3) Otherwise AWS Terrarium found a genuinely higher physical peak missing from OSM!
  return {
    ...demPeak,
    source: 'terrarium',
  };
}

export async function findHighestPeakInArea(
  lng,
  lat,
  {
    radiusKm = 5,
    fallbackRadiusKm = 5,
    fetchImpl = globalThis.fetch,
    decodePngImpl = null,
    useTerrarium = true,
    useCache = true,
    useSharedCache = true,
    signal = undefined,
  } = {}
) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (typeof fetchImpl !== 'function') return null;

  if (useCache) {
    const cached = readCachedPeak(lng, lat, radiusKm);
    if (cached !== undefined) return cached;
  }

  const sharedKey = useSharedCache ? makeSharedPeakKey(lng, lat, radiusKm) : null;
  const computeCtl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const onOuterAbort = () => computeCtl?.abort();
  if (signal && computeCtl) {
    if (signal.aborted) computeCtl.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const computeSignal = computeCtl ? computeCtl.signal : signal;

  const computePeak = async () => {
    // Run OpenFreeMap `mountain_peak` + AWS Terrarium global elevation scan in parallel!
    const [osmRes, demRes] = await Promise.all([
      fetchOsmPeaks(lng, lat, radiusKm, { fetchImpl, signal: computeSignal }),
      useTerrarium
        ? findHighestTerrariumPeak(lng, lat, radiusKm, {
            fetchImpl,
            decodePngImpl,
            signal: computeSignal,
          })
        : Promise.resolve({ peak: null, okCount: 0 }),
    ]);

    const totalOk = osmRes.okCount + demRes.okCount;
    let winner = reconcileDemAndOsmPeak(demRes.peak, osmRes.peaks, lng, lat, radiusKm);

    if (winner) {
      const finalDistM = haversineMeters(lng, lat, winner.lng, winner.lat);
      if (finalDistM <= radiusKm * 1000) {
        if (!winner.name && osmRes.tpl) {
          const nearLabel = await resolveLabelNearSummit(
            osmRes.tpl,
            winner.lng,
            winner.lat,
            fetchImpl,
            computeSignal,
            radiusKm
          );
          if (nearLabel) winner = { ...winner, name: nearLabel };
        }
        return {
          peak: { ...winner, distM: finalDistM, radiusKm },
          totalOk,
          fromShared: false,
        };
      }
    }

    if (fallbackRadiusKm > radiusKm && osmRes.tpl) {
      const widerTiles = tilesCoveringRadius(lng, lat, fallbackRadiusKm, 8, 9);
      const widerRes = await fetchPeaksForTiles(osmRes.tpl, widerTiles, fetchImpl, computeSignal);
      const best = selectHighestPeak(widerRes.peaks, lng, lat, fallbackRadiusKm);
      if (best) {
        return {
          peak: { ...best, source: 'osm', radiusKm: fallbackRadiusKm },
          totalOk: totalOk + widerRes.okCount,
          fromShared: false,
        };
      }
    }

    return { peak: null, totalOk, fromShared: false };
  };

  // Race Supabase shared geo-cache in parallel against live Terrarium+OSM scan (zero miss penalty!)
  const sharedLookup = sharedKey
    ? getSharedGeoCache(sharedKey, { kind: 'peak', fetchImpl, signal }).then((p) => {
        if (!p || !Number.isFinite(Number(p.lng)) || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.ele))) {
          throw new Error('miss');
        }
        const pLng = Number(p.lng);
        const pLat = Number(p.lat);
        const distM = haversineMeters(lng, lat, pLng, pLat);
        if (distM > radiusKm * 1000) throw new Error('outside-radius');
        computeCtl?.abort();
        return {
          peak: {
            name: String(p.name || ''),
            ele: Number(p.ele),
            lng: pLng,
            lat: pLat,
            distM,
            peakClass: String(p.peakClass || 'peak'),
            source: String(p.source || 'shared'),
            radiusKm,
          },
          totalOk: 1,
          fromShared: true,
        };
      })
    : null;

  try {
    let outcome;
    if (sharedLookup) {
      const computePromise = computePeak().then((res) => {
        if (!res.peak && res.totalOk === 0) throw new Error('compute-empty');
        return res;
      });
      try {
        outcome = await Promise.any([sharedLookup, computePromise]);
      } catch {
        outcome = await computePeak();
      }
    } else {
      outcome = await computePeak();
    }

    if (outcome?.peak) {
      if (useCache) writeCachedPeak(lng, lat, outcome.peak, radiusKm);
      if (sharedKey && !outcome.fromShared) {
        putSharedGeoCache(
          sharedKey,
          'peak',
          {
            name: outcome.peak.name || '',
            ele: Math.round(outcome.peak.ele),
            lng: Number(outcome.peak.lng.toFixed(6)),
            lat: Number(outcome.peak.lat.toFixed(6)),
            peakClass: outcome.peak.peakClass || 'peak',
            source: outcome.peak.source || 'hybrid',
          },
          { fetchImpl }
        );
      }
      return outcome.peak;
    }

    if (useCache && outcome?.totalOk > 0) writeCachedPeak(lng, lat, null, radiusKm);
    return null;
  } finally {
    if (signal && computeCtl) signal.removeEventListener('abort', onOuterAbort);
  }
}

export function formatElevationM(ele) {
  if (!Number.isFinite(ele)) return '';
  return `${Math.round(ele).toLocaleString('en-US')} m`;
}

export function formatPeakDistance(distM) {
  if (!Number.isFinite(distM)) return '';
  return distM < 1000 ? `${Math.round(distM)} m` : `${(distM / 1000).toFixed(1)} km`;
}

// --- Escalating "Next Higher Peak" & Local Runner-Up Peak Discovery ---

function isPeakExcluded(cand, excludeList, excludeRadiusM = 240) {
  if (!cand || !Number.isFinite(cand.lng) || !Number.isFinite(cand.lat)) return true;
  for (const ex of excludeList) {
    if (!ex || !Number.isFinite(ex.lng) || !Number.isFinite(ex.lat)) continue;
    if (haversineMeters(cand.lng, cand.lat, ex.lng, ex.lat) <= excludeRadiusM) return true;
  }
  return false;
}

async function findTerrariumRankedPeaks(
  lng,
  lat,
  radiusKm,
  {
    maxPeaks = 6,
    minSeparationM = 400,
    fetchImpl,
    decodePngImpl,
    signal,
    extraSeedPoints = [],
  } = {}
) {
  await initGeoWasm().catch(() => null);
  const decodePng = decodePngImpl || decodePngInBrowser;
  const maxDistM = radiusKm * 1000;

  if (radiusKm <= 10) {
    const z12Tiles = tilesCoveringRadius(lng, lat, radiusKm, 12, 9);
    const buckets = new Map();
    let okCount = 0;
    await Promise.all(
      z12Tiles.map(async ({ x, y, z }) => {
        const url = TERRARIUM_URL_TPL
          .replace('{z}', String(z))
          .replace('{x}', String(x))
          .replace('{y}', String(y));
        try {
          const res = await fetchImpl(url, signal ? { signal } : undefined);
          if (!res.ok) return;
          const decoded = await decodePng(res);
          if (!decoded?.data) return;
          okCount += 1;
          scanTerrariumTile(
            decoded.data,
            decoded.width,
            decoded.height,
            x,
            y,
            z,
            lng,
            lat,
            maxDistM,
            {
              bpp: decoded.bpp || 4,
              maxSpikeJumpM: 65,
              minSupportNeighbors: 3,
              collectBuckets: buckets,
              bucketScale: 250,
            }
          );
        } catch {}
      })
    );
    const ranked = Array.from(buckets.values()).sort((a, b) => b.ele - a.ele);
    const peaks = [];
    for (const cand of ranked) {
      if (!Number.isFinite(cand.ele) || cand.ele <= 1) continue;
      if (peaks.every((p) => haversineMeters(p.lng, p.lat, cand.lng, cand.lat) >= minSeparationM)) {
        peaks.push({
          name: '',
          ele: Math.round(cand.ele),
          lng: cand.lng,
          lat: cand.lat,
          distM: cand.distM ?? haversineMeters(lng, lat, cand.lng, cand.lat),
          peakClass: 'peak',
          source: 'terrarium',
        });
        if (peaks.length >= maxPeaks) break;
      }
    }
    return { peaks, okCount };
  }

  // Wide radius (> 10 km): 2-stage coarse z8 -> z12 refinement of top distinct peaks
  const coarseTiles = tilesCoveringRadius(lng, lat, radiusKm, 8, 9);
  const buckets = new Map();
  let okCount = 0;
  await Promise.all(
    coarseTiles.map(async ({ x, y, z }) => {
      const url = TERRARIUM_URL_TPL
        .replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));
      try {
        const res = await fetchImpl(url, signal ? { signal } : undefined);
        if (!res.ok) return;
        const decoded = await decodePng(res);
        if (!decoded?.data) return;
        okCount += 1;
        scanTerrariumTile(
          decoded.data,
          decoded.width,
          decoded.height,
          x,
          y,
          z,
          lng,
          lat,
          maxDistM,
          {
            bpp: decoded.bpp || 4,
            maxSpikeJumpM: 160,
            minSupportNeighbors: 2,
            collectBuckets: buckets,
            bucketScale: 20,
          }
        );
      } catch {}
    })
  );

  const ranked = Array.from(buckets.values()).sort((a, b) => b.ele - a.ele);
  const seeds = [];
  const seedSep = Math.max(3500, minSeparationM);
  for (const cand of ranked) {
    if (seeds.every((s) => haversineMeters(s.lng, s.lat, cand.lng, cand.lat) >= seedSep)) {
      seeds.push(cand);
      if (seeds.length >= Math.min(6, maxPeaks + 1)) break;
    }
  }
  for (const pt of extraSeedPoints) {
    if (pt && Number.isFinite(pt.lng) && Number.isFinite(pt.lat)) {
      seeds.push({ lng: pt.lng, lat: pt.lat, ele: pt.ele || 0 });
    }
  }
  if (!seeds.length) return { peaks: [], okCount };

  const uniqueZ12 = new Map();
  for (const s of seeds) {
    const t = lonLatToTile(s.lng, s.lat, 12);
    const key = `${t.x},${t.y}`;
    if (!uniqueZ12.has(key)) uniqueZ12.set(key, { x: t.x, y: t.y, z: 12 });
  }

  const refinedBuckets = new Map();
  let refinedOk = 0;
  await Promise.all(
    Array.from(uniqueZ12.values()).map(async ({ x, y, z }) => {
      const url = TERRARIUM_URL_TPL
        .replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));
      try {
        const res = await fetchImpl(url, signal ? { signal } : undefined);
        if (!res.ok) return;
        const decoded = await decodePng(res);
        if (!decoded?.data) return;
        refinedOk += 1;
        scanTerrariumTile(
          decoded.data,
          decoded.width,
          decoded.height,
          x,
          y,
          z,
          lng,
          lat,
          maxDistM,
          {
            bpp: decoded.bpp || 4,
            maxSpikeJumpM: 75,
            minSupportNeighbors: 3,
            collectBuckets: refinedBuckets,
            bucketScale: 120,
          }
        );
      } catch {}
    })
  );

  const sourceList = refinedOk > 0
    ? Array.from(refinedBuckets.values()).sort((a, b) => b.ele - a.ele)
    : seeds.sort((a, b) => b.ele - a.ele);
  const peaks = [];
  for (const cand of sourceList) {
    if (!Number.isFinite(cand.ele) || cand.ele <= 1) continue;
    if (peaks.every((p) => haversineMeters(p.lng, p.lat, cand.lng, cand.lat) >= minSeparationM)) {
      peaks.push({
        name: '',
        ele: Math.round(cand.ele),
        lng: cand.lng,
        lat: cand.lat,
        distM: cand.distM ?? haversineMeters(lng, lat, cand.lng, cand.lat),
        peakClass: 'peak',
        source: 'terrarium',
      });
      if (peaks.length >= maxPeaks) break;
    }
  }
  return { peaks, okCount: okCount + refinedOk };
}

function attachMatchingOsmName(demPeak, osmPeaks, radiusKm) {
  if (!demPeak || !Array.isArray(osmPeaks) || !osmPeaks.length) return demPeak;
  const matchDistM = Math.min(2400, Math.max(850, radiusKm * 180));
  const matchEleDiffM = radiusKm <= 10 ? 30 : 45;
  let bestMatch = null;
  for (const pk of osmPeaks) {
    if (!pk?.name || !Number.isFinite(pk.ele)) continue;
    const d = haversineMeters(demPeak.lng, demPeak.lat, pk.lng, pk.lat);
    if (d <= matchDistM && Math.abs(pk.ele - demPeak.ele) <= matchEleDiffM) {
      if (!bestMatch || d < bestMatch.d) {
        bestMatch = { pk, d };
      }
    }
  }
  if (bestMatch) {
    return {
      ...demPeak,
      name: bestMatch.pk.name,
      ele: Math.max(demPeak.ele, bestMatch.pk.ele),
      lng: bestMatch.pk.lng,
      lat: bestMatch.pk.lat,
      source: 'hybrid',
    };
  }
  return demPeak;
}

export async function findNextPeakInArea(
  lng,
  lat,
  {
    mode = 'higher', // 'higher' (escalating 10->25->50km taller peak) | 'runner_up' (next distinct 5km peak)
    currentPeak = null,
    excludePeaks = [],
    minEle = null,
    radiiKm = null,
    fetchImpl = globalThis.fetch,
    decodePngImpl = null,
    useTerrarium = true,
    signal = undefined,
  } = {}
) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (typeof fetchImpl !== 'function') return null;

  const excludeList = [];
  if (currentPeak && Number.isFinite(currentPeak.lng) && Number.isFinite(currentPeak.lat)) {
    excludeList.push({ lng: currentPeak.lng, lat: currentPeak.lat });
  }
  for (const ex of excludePeaks || []) {
    if (ex && Number.isFinite(ex.lng) && Number.isFinite(ex.lat)) {
      excludeList.push({ lng: ex.lng, lat: ex.lat });
    }
  }

  const isHigherMode = mode !== 'runner_up';
  const targetMinEle = Number.isFinite(minEle)
    ? minEle
    : isHigherMode && currentPeak && Number.isFinite(currentPeak.ele)
      ? Math.round(currentPeak.ele) + 5
      : 2;
  const searchRadii = Array.isArray(radiiKm) && radiiKm.length
    ? radiiKm
    : isHigherMode
      ? [10, 25, 50]
      : [5];

  for (const r of searchRadii) {
    if (signal?.aborted) return null;
    const maxDistM = r * 1000;
    const excludeRadiusM = isHigherMode ? (r <= 10 ? 450 : 600) : 650;
    const minSepM = isHigherMode ? (r <= 10 ? 600 : 2000) : 650;

    const [osmRes, demRes] = await Promise.all([
      fetchOsmPeaks(lng, lat, r, { fetchImpl, signal }),
      useTerrarium
        ? findTerrariumRankedPeaks(lng, lat, r, {
            maxPeaks: 8,
            minSeparationM: minSepM,
            fetchImpl,
            decodePngImpl,
            signal,
          })
        : Promise.resolve({ peaks: [], okCount: 0 }),
    ]);

    const candidates = [];
    for (const dp of demRes.peaks || []) {
      const merged = attachMatchingOsmName(dp, osmRes.peaks, r);
      const distM = haversineMeters(lng, lat, merged.lng, merged.lat);
      if (distM > maxDistM) continue;
      if (merged.ele < targetMinEle) continue;
      if (isPeakExcluded(merged, excludeList, excludeRadiusM)) continue;
      candidates.push({ ...merged, distM });
    }
    for (const op of osmRes.peaks || []) {
      const distM = haversineMeters(lng, lat, op.lng, op.lat);
      if (distM > maxDistM) continue;
      if (op.ele < targetMinEle) continue;
      if (isPeakExcluded(op, excludeList, excludeRadiusM)) continue;
      candidates.push({ ...op, distM, source: 'osm' });
    }

    if (!candidates.length) continue;

    // For 'higher', pick the closest peak that beats currentPeak (or highest among tall nearby peaks?
    // Highest within this radius ring gives the true next summit milestone for the radius!).
    candidates.sort((a, b) => {
      const eleDiff = b.ele - a.ele;
      if (Math.abs(eleDiff) > 3) return eleDiff;
      if (Boolean(b.name) !== Boolean(a.name)) return b.name ? 1 : -1;
      return a.distM - b.distM;
    });

    let winner = candidates[0];
    if (!winner.name && osmRes.tpl) {
      const nearLabel = await resolveLabelNearSummit(
        osmRes.tpl,
        winner.lng,
        winner.lat,
        fetchImpl,
        signal,
        r
      );
      if (nearLabel) winner = { ...winner, name: nearLabel };
    }
    return {
      ...winner,
      radiusKm: r,
      searchRadiusKm: r,
      mode: isHigherMode ? 'higher' : 'runner_up',
    };
  }

  return null;
}
