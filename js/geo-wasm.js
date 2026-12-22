// bibo.run — Rust WebAssembly Geo Core Loader (17.7 KB gzipped)
// Accelerates Terrarium elevation peak scanning and Bidirectional A* pedestrian routing.
// Fails gracefully to null so callers fall back transparently to JS on unsupported runtimes.

const WASM_URL = new URL('../wasm/bibo_geo.wasm?v=116', import.meta.url);

let wasmExports = null;
let wasmInitPromise = null;

async function loadWasmBytes() {
  if (typeof WebAssembly === 'undefined') return null;

  // Browser / Worker streaming instantiation (fastest path)
  if (typeof fetch === 'function' && WASM_URL.protocol !== 'file:') {
    try {
      const res = await fetch(WASM_URL);
      if (!res.ok) return null;
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          const { instance } = await WebAssembly.instantiateStreaming(res.clone());
          return instance.exports;
        } catch {}
      }
      const bytes = await res.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes);
      return instance.exports;
    } catch {
      return null;
    }
  }

  // Node.js / file:// fallback for unit tests & benchmarks
  try {
    const fs = await import('node:fs');
    const bytes = fs.readFileSync(WASM_URL);
    const { instance } = await WebAssembly.instantiate(bytes);
    return instance.exports;
  } catch {
    return null;
  }
}

export function initGeoWasm() {
  if (wasmExports) return Promise.resolve(wasmExports);
  if (!wasmInitPromise) {
    wasmInitPromise = loadWasmBytes()
      .then((exp) => {
        wasmExports = exp || null;
        return wasmExports;
      })
      .catch(() => null);
  }
  return wasmInitPromise;
}

export function getGeoWasmSync() {
  return wasmExports;
}

// Fast Rust WASM replacement for scanTerrariumTile (when collectBuckets is unused)
export function scanTerrariumTileWasm(
  rgba,
  width,
  height,
  tx,
  ty,
  z,
  originLng,
  originLat,
  maxDistM,
  { bpp = 4, maxSpikeJumpM = 80, minSupportNeighbors = 3 } = {}
) {
  const w = wasmExports;
  if (!w || !rgba || width <= 0 || height <= 0) return undefined;
  const byteLen = width * height * bpp;
  if (rgba.length < byteLen) return undefined;

  const rgbaPtr = w.alloc_u8(byteLen);
  const outPtr = w.alloc_f64(4);
  try {
    const memU8 = new Uint8Array(w.memory.buffer, rgbaPtr, byteLen);
    memU8.set(rgba.length === byteLen ? rgba : rgba.subarray(0, byteLen));

    const found = w.scan_terrarium_rgba(
      rgbaPtr,
      width,
      height,
      bpp,
      tx,
      ty,
      z,
      originLng,
      originLat,
      maxDistM,
      maxSpikeJumpM,
      minSupportNeighbors,
      outPtr
    );
    if (!found) return null;

    const out = new Float64Array(w.memory.buffer, outPtr, 4);
    return {
      ele: out[0],
      lng: out[1],
      lat: out[2],
      distM: out[3],
    };
  } catch {
    return undefined;
  } finally {
    w.free_u8(rgbaPtr, byteLen);
    w.free_f64(outPtr, 4);
  }
}

// Fast Rust WASM road graph builder + walking-weighted Bidirectional A*
export function routeBidirAStarWasm(
  lines,
  snapDeg,
  startLngLat,
  goalLngLat,
  { startSeedRadiusM = 350, maxExpansions = 60000 } = {}
) {
  const w = wasmExports;
  if (!w || !Array.isArray(lines) || !lines.length) return undefined;

  // Count total points and valid lines
  let totalPts = 0;
  let lineCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const item = lines[i];
    const pts = Array.isArray(item) ? item : item?.pts;
    if (Array.isArray(pts) && pts.length >= 2) {
      totalPts += pts.length;
      lineCount += 1;
    }
  }
  if (lineCount === 0 || totalPts < 2) return null;

  const ptsPtr = w.alloc_f64(totalPts * 2);
  const offPtr = w.alloc_u32(lineCount + 1);
  const wgtPtr = w.alloc_f32(lineCount);

  try {
    const ptsView = new Float64Array(w.memory.buffer, ptsPtr, totalPts * 2);
    const offView = new Uint32Array(w.memory.buffer, offPtr, lineCount + 1);
    const wgtView = new Float32Array(w.memory.buffer, wgtPtr, lineCount);

    let pIdx = 0;
    let lIdx = 0;
    for (let i = 0; i < lines.length; i++) {
      const item = lines[i];
      const pts = Array.isArray(item) ? item : item?.pts;
      if (!Array.isArray(pts) || pts.length < 2) continue;
      offView[lIdx] = pIdx;
      wgtView[lIdx] = Array.isArray(item) ? 1.0 : Number(item?.weight || 1.0);
      for (let j = 0; j < pts.length; j++) {
        ptsView[pIdx * 2] = pts[j][0];
        ptsView[pIdx * 2 + 1] = pts[j][1];
        pIdx += 1;
      }
      lIdx += 1;
    }
    offView[lIdx] = pIdx;

    const outLen = w.route_bidir_astar(
      ptsPtr,
      totalPts,
      offPtr,
      wgtPtr,
      lineCount,
      snapDeg,
      startLngLat[0],
      startLngLat[1],
      goalLngLat[0],
      goalLngLat[1],
      startSeedRadiusM,
      maxExpansions
    );
    if (!outLen || outLen < 2) return null;

    const resPtr = w.result_coords_ptr();
    const resView = new Float64Array(w.memory.buffer, resPtr, outLen * 2);
    const coords = new Array(outLen);
    for (let i = 0; i < outLen; i++) {
      coords[i] = [resView[i * 2], resView[i * 2 + 1]];
    }

    return {
      coords,
      reached: w.result_meta(0) === 1,
      visitedNodes: w.result_meta(1),
      totalNodes: w.result_meta(2),
    };
  } catch {
    return undefined;
  } finally {
    w.free_f64(ptsPtr, totalPts * 2);
    w.free_u32(offPtr, lineCount + 1);
    w.free_f32(wgtPtr, lineCount);
  }
}
