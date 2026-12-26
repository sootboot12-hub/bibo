// bibo.run — Off-Main-Thread Geo Web Worker
// Runs Rust WASM Terrarium peak scanning, MVT decoding, and Hybrid + Bidirectional A*
// routing completely off the UI thread so map panning stays locked at 60/120 fps.

import { initGeoWasm } from './geo-wasm.js?v=116';
import { findHighestPeakInArea, findNextPeakInArea } from './peak-finder.js?v=125';
import { findClosestRouteAStar } from './astar-router.js?v=116';

// Pre-warm Rust WASM immediately when the worker boots
initGeoWasm().catch(() => {});

const activeControllers = new Map(); // id -> AbortController

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'abort') {
    const ctl = activeControllers.get(msg.id);
    if (ctl) {
      ctl.abort();
      activeControllers.delete(msg.id);
    }
    return;
  }

  const { id, type } = msg;
  const controller = new AbortController();
  activeControllers.set(id, controller);

  try {
    if (type === 'findPeak') {
      const peak = await findHighestPeakInArea(msg.lng, msg.lat, {
        radiusKm: msg.radiusKm ?? 5,
        fallbackRadiusKm: msg.fallbackRadiusKm ?? 5,
        useCache: false, // localStorage is handled on main thread; Supabase shared cache runs inside
        signal: controller.signal,
      });
      self.postMessage({ id, ok: true, result: peak });
    } else if (type === 'findNextPeak') {
      const peak = await findNextPeakInArea(msg.lng, msg.lat, {
        mode: msg.mode || 'higher',
        currentPeak: msg.currentPeak || null,
        excludePeaks: msg.excludePeaks || [],
        minEle: msg.minEle,
        radiiKm: msg.radiiKm,
        signal: controller.signal,
      });
      self.postMessage({ id, ok: true, result: peak });
    } else if (type === 'findRoute') {
      const route = await findClosestRouteAStar(msg.startLngLat, msg.goalLngLat, {
        signal: controller.signal,
      });
      self.postMessage({ id, ok: true, result: route });
    } else {
      self.postMessage({ id, ok: false, error: `Unknown worker task: ${type}` });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || 'Worker error' });
  } finally {
    activeControllers.delete(id);
  }
};
