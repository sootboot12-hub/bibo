// Run with Node 22.7+ (no npm dependencies). Add --bench to time the same replay.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { performance as clock } from 'node:perf_hooks';
import { GroundPlaneVIO } from '../js/visual-slam.js';
import { createFrameProfiler } from '../js/frame-profile.js';

let now = 1000;
let frame;
const video = { readyState: 4, videoWidth: 720, videoHeight: 1440 };
const pose = { x: -Math.sin(0.25), y: 0, z: 0, w: Math.cos(0.25) };
globalThis.performance = { now: () => now };
globalThis.window = { innerWidth: 360, innerHeight: 720 };
globalThis.document = {
  createElement: () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => frame }),
  }),
};
globalThis.fetch = async (url) => ({ ok: true, arrayBuffer: () => readFile(url) });

// Precompute textured ground translating by subpixel increments on a loop.
const images = Array.from({ length: 40 }, (_, i) => {
  const data = new Uint8ClampedArray(160 * 120 * 4);
  for (let y = 0; y < 120; y++) {
    for (let x = 0; x < 160; x++) {
      const u = x + 4 * Math.sin(i * Math.PI / 20);
      const v = y + 2 * Math.cos(i * Math.PI / 20);
      const value = 128 + 40 * Math.sin(u * 1.1 + v * 0.21)
        + 45 * Math.sin(v * 1.2 - u * 0.1) + 35 * Math.sin(v * 0.71 + u * 0.76);
      const p = (y * 160 + x) * 4;
      data.fill(value, p, p + 3);
      data[p + 3] = 255;
    }
  }
  return { data };
});

const Reference = process.env.VIO_BASELINE
  ? (await import(pathToFileURL(process.env.VIO_BASELINE))).GroundPlaneVIO
  : GroundPlaneVIO;
const js = new Reference();
const wasm = new GroundPlaneVIO();
function compare(a, b) {
  assert.equal(a.locked, b.locked);
  assert.equal(a.inliers, b.inliers);
  assert.ok(Math.abs(a.east - b.east) < 1e-7);
  assert.ok(Math.abs(a.north - b.north) < 1e-7);
}

let moved = false;
let locked = false;
const flat = { data: new Uint8ClampedArray(160 * 120 * 4) };
for (let i = 0; i < 220; i++) {
  if (i === 8) {
    // Complete the asynchronous upgrade between two moving frames.
    assert.ok(await wasm.enableWasm());
    assert.deepEqual(wasm.prevGray, js.prevGray);
  }
  if (i === 100) {
    js.reset();
    wasm.reset();
  }
  frame = i >= 50 && i < 70 ? flat : images[i % images.length];
  const angle = i > 120 ? 0.04 * Math.sin(i * 0.23) : 0;
  const q = { x: -Math.sin(0.25 + angle), y: 0, z: 0, w: Math.cos(0.25 + angle) };
  now += 33;
  const a = js.update(video, q);
  const b = wasm.update(video, q);
  compare(a, b);
  assert.equal(wasm.features.length, js.features.length);
  if (i >= 8) assert.equal(wasm.backend, 'Wasm');
  if (i === 69) assert.equal(b.locked, false);
  if (i === 100) assert.equal(b.inliers, 0);
  moved ||= Math.abs(b.east) > 0.01;
  locked ||= b.locked;
  now += 5;
  compare(js.update(video, q), wasm.update(video, q)); // rate-limited gyro-only update
}
assert.ok(moved && locked && wasm._calibrationSamples > 0);
assert.equal(wasm._trackPair(4, 52, 4, 52), null);
assert.equal(wasm._trackPair(100, 100, 155, 100), null);
assert.equal(wasm._trackPair(100, 100, NaN, 80), null);

// Trap during tracking, then continue from the same frame without stale output.
wasm._klt.step_frame = () => { throw new WebAssembly.RuntimeError('simulated trap'); };
now += 33;
frame = images[20];
compare(js.update(video, pose), wasm.update(video, pose));
assert.equal(wasm.backend, 'JS');
assert.equal(await new GroundPlaneVIO(80, 60).enableWasm(), false);
const fetchFile = globalThis.fetch;
for (const response of [{ ok: false }, { ok: true, arrayBuffer: () => new Uint8Array() }]) {
  globalThis.fetch = async () => response;
  assert.equal(await wasm.enableWasm(), false);
  assert.equal(wasm.backend, 'JS');
}
globalThis.fetch = fetchFile;

const bar = {};
const record = createFrameProfiler(bar);
for (let i = 0; i <= 150; i++) record(i * 20, 'JS', i % 2 ? 1.5 : null);
assert.equal(bar.textContent, 'JS · 50 FPS · p95 frame 20.0ms · track 1.5ms');
record(3020, 'XR', null);
assert.equal(bar.textContent, 'XR · sampling…');
record(6000, 'XR', null);
assert.equal(bar.textContent, 'XR · sampling…');
console.log('Tracking parity, reset, loss, calibration, fallback and profiler checks passed.');

if (process.argv.includes('--bench')) {
  const accelerated = new GroundPlaneVIO();
  assert.ok(await accelerated.enableWasm());
  const trackers = [new GroundPlaneVIO(), accelerated];
  if (Reference !== GroundPlaneVIO) trackers.unshift(new Reference());
  const samples = trackers.map(() => []);
  // Alternate order every frame to limit scheduling and thermal bias.
  for (let i = 0; i < 2400; i++) {
    frame = images[i % images.length];
    now += 1000 / 30;
    for (let j = 0; j < trackers.length; j++) {
      const index = (i + j) % trackers.length;
      const tracker = trackers[index];
      const start = clock.now();
      const result = tracker.update(video, pose);
      const ms = clock.now() - start;
      if (i >= 400) {
        assert.ok(result.locked);
        samples[index].push(ms);
      }
    }
  }
  assert.equal(accelerated.backend, 'Wasm');
  console.log('Synthetic VIO update in ms, excluding capture and rendering (2000 samples per backend)');
  for (const [index, times] of samples.entries()) {
    times.sort((a, b) => a - b);
    const pct = p => times[Math.ceil(times.length * p / 100) - 1].toFixed(3);
    console.log(trackers[index].backend ?? 'Original', 'p50', pct(50), 'p95', pct(95), 'p99', pct(99));
  }
}
