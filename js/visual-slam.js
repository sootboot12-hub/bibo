// bibo.run — Gyro-Guided Ground-Plane Visual-Inertial Odometry (6DoF for iOS & Standard Camera Mode)
// Tracks high-contrast corner features on the physical floor/sidewalk in <video> using
// gyro-predicted Lucas-Kanade (KLT) with forward-backward verification, ray-casts them onto
// the horizontal ground plane y = 0, and recovers real metric camera translation (dEast, dNorth)
// so Bibo stays anchored in physical space on BOTH iOS Safari and non-WebXR Android!

const DEG2RAD = Math.PI / 180;

function qConj(q) {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

function qMul(a, b) {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function qRot(q, vx, vy, vz) {
  const tx = 2 * (q.y * vz - q.z * vy);
  const ty = 2 * (q.z * vx - q.x * vz);
  const tz = 2 * (q.x * vy - q.y * vx);
  return {
    x: vx + q.w * tx + (q.y * tz - q.z * ty),
    y: vy + q.w * ty + (q.z * tx - q.x * tz),
    z: vz + q.w * tz + (q.x * ty - q.y * tx),
  };
}

function qSlerp(a, b, t) {
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let bw = b.w;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    const x = a.x + (bx - a.x) * t;
    const y = a.y + (by - a.y) * t;
    const z = a.z + (bz - a.z) * t;
    const w = a.w + (bw - a.w) * t;
    const len = Math.hypot(x, y, z, w) || 1;
    return { x: x / len, y: y / len, z: z / len, w: w / len };
  }
  const theta0 = Math.acos(Math.min(1, dot));
  const sin0 = Math.sin(theta0);
  const w0 = Math.sin((1 - t) * theta0) / sin0;
  const w1 = Math.sin(t * theta0) / sin0;
  return {
    x: a.x * w0 + bx * w1,
    y: a.y * w0 + by * w1,
    z: a.z * w0 + bz * w1,
    w: a.w * w0 + bw * w1,
  };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length & 1 ? s[mid] : (s[mid - 1] + s[mid]) * 0.5;
}

export class GroundPlaneVIO {
  constructor(width = 160, height = 120) {
    this.w = width;
    this.h = height;
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

    this.prevGray = new Float32Array(width * height);
    this.currGray = new Float32Array(width * height);
    this._klt = null;
    // Sequential forward/backward searches can reuse the same scratch space.
    this._template = new Float32Array(49);
    this._gradientX = new Float32Array(49);
    this._gradientY = new Float32Array(49);
    this.hasPrev = false;
    this.prevQuat = null;
    this.prevAt = 0;
    // Same-clock quaternion history + online self-calibrating shutter latency & effective video FOV!
    this._quatHistory = [];
    this.videoLatencyMs = 40; // Auto-calibrates in [0..120ms] per phone during normal turns
    this.calibratedFovDeg = 58; // Auto-calibrates in [38..76deg] per phone (4:3 / 16:9 lens!)
    this._calibrationSamples = 0;

    // Active tracked 2D corner points in normalized viewport UV [0..1]
    this._featurePool = Array.from({ length: 32 }, () => ({ x: 0, y: 0, age: 0 }));
    this.features = []; // [{ x, y, age }] in pixel coords [0..w, 0..h]
    this.maxFeatures = 32;
    this.minFeatures = 14;

    // Accumulated metric camera displacement in ENU meters relative to anchor
    this.east = 0;
    this.north = 0;
    this.inlierCount = 0;
    this.isLocked = false;
    this.lastTickAt = 0;
    this.minIntervalMs = 24; // ~40 Hz tracking
    this._lockedUntil = 0;
  }

  get backend() {
    return this._klt ? 'Wasm' : 'JS';
  }

  // Keep tracking in JS during compilation. If the module arrives mid-run,
  // preserve the last sample, active features, and matching gyro timestamp.
  async enableWasm() {
    if (this.w !== 160 || this.h !== 120 || typeof WebAssembly === 'undefined') return false;
    try {
      const response = await fetch(new URL('./klt.wasm?v=2', import.meta.url));
      if (!response.ok) return false;
      const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
      const {
        memory,
        RGBA,
        FRAMES,
        FEATURES,
        RESULT,
        track_pair,
        rgba_to_gray,
        seed_features,
        step_frame,
        rotation_residual,
      } = instance.exports;
      if (
        typeof track_pair !== 'function' ||
        typeof rgba_to_gray !== 'function' ||
        typeof seed_features !== 'function' ||
        typeof step_frame !== 'function' ||
        typeof rotation_residual !== 'function'
      ) {
        return false;
      }
      const n = this.w * this.h;
      const rgba = new Uint8ClampedArray(memory.buffer, RGBA.value, n * 4);
      const first = new Float32Array(memory.buffer, FRAMES.value, n);
      const second = new Float32Array(memory.buffer, FRAMES.value + first.byteLength, n);
      const features = new Float64Array(memory.buffer, FEATURES.value, this.maxFeatures * 3);
      const result = new Float64Array(memory.buffer, RESULT.value, 8);
      if (this.hasPrev) first.set(this.prevGray);
      const featCount = Math.min(this.features.length, this.maxFeatures);
      for (let i = 0; i < featCount; i++) {
        const f = this.features[i];
        const base = i * 3;
        features[base] = f.x;
        features[base + 1] = f.y;
        features[base + 2] = f.age;
      }
      this.prevGray = first;
      this.currGray = second;
      this._klt = {
        rgba,
        first,
        features,
        result,
        track_pair,
        rgba_to_gray,
        seed_features,
        step_frame,
        rotation_residual,
      };
      return true;
    } catch {
      // Offline cache miss, unsupported engine or CSP. Keep the JS tracker.
      return false;
    }
  }

  _syncFeaturesFromWasm(count) {
    const src = this._klt.features;
    const pool = this._featurePool;
    this.features.length = count;
    for (let i = 0; i < count; i++) {
      const base = i * 3;
      const f = pool[i];
      f.x = src[base];
      f.y = src[base + 1];
      f.age = src[base + 2];
      this.features[i] = f;
    }
  }

  _commitFrame(quat, now) {
    const previous = this.prevGray;
    this.prevGray = this.currGray;
    this.currGray = previous;
    this.prevQuat = quat;
    this.prevAt = now;
    this.hasPrev = true;
  }

  reset() {
    this.hasPrev = false;
    this.prevQuat = null;
    this.prevAt = 0;
    this._quatHistory = [];
    this.features = [];
    this.east = 0;
    this.north = 0;
    this.inlierCount = 0;
    this.isLocked = false;
    this._lockedUntil = 0;
  }

  resetOriginOnly() {
    this.east = 0;
    this.north = 0;
  }

  /**
   * Rotate accumulated VIO displacement & gyro history by a pure North-frame calibration jump
   * so late compass lock causes zero fake translation spike!
   */
  rotateAccumulatedOffset(deltaHeadingDeg) {
    if (!Number.isFinite(deltaHeadingDeg) || Math.abs(deltaHeadingDeg) < 1e-4) return;
    const rad = deltaHeadingDeg * DEG2RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const nextE = this.east * cos + this.north * sin;
    const nextN = this.north * cos - this.east * sin;
    this.east = nextE;
    this.north = nextN;

    const qYaw = {
      x: 0,
      y: Math.sin(-rad * 0.5),
      z: 0,
      w: Math.cos(-rad * 0.5),
    };
    if (this.prevQuat) {
      this.prevQuat = qMul(qYaw, this.prevQuat);
    }
    for (let i = 0; i < this._quatHistory.length; i++) {
      this._quatHistory[i].q = qMul(qYaw, this._quatHistory[i].q);
    }
  }

  /**
   * Bilinear grayscale sample at sub-pixel (x, y).
   */
  _sample(img, x, y) {
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const i = y0 * this.w + x0;
    const a = img[i];
    const b = img[i + 1];
    const c = img[i + this.w];
    const d = img[i + this.w + 1];
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  }

  /**
   * Track one 7x7 patch from imgA (px, py) to imgB starting at initial guess (gx, gy)
   * via 4-iteration inverse-compositional Lucas-Kanade.
   */
  _trackPatch(imgA, imgB, px, py, gx, gy) {
    const w = this.w;
    const h = this.h;
    const r = 3; // 7x7 window
    if (px < r + 2 || px >= w - r - 2 || py < r + 2 || py >= h - r - 2) return null;

    // Precompute template patch & spatial gradients in imgA
    let gxx = 0;
    let gxy = 0;
    let gyy = 0;
    const tpl = this._template;
    const ixArr = this._gradientX;
    const iyArr = this._gradientY;
    let k = 0;

    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const sx = px + dx;
        const sy = py + dy;
        const v = this._sample(imgA, sx, sy);
        const ix = (this._sample(imgA, sx + 1, sy) - this._sample(imgA, sx - 1, sy)) * 0.5;
        const iy = (this._sample(imgA, sx, sy + 1) - this._sample(imgA, sx, sy - 1)) * 0.5;
        tpl[k] = v;
        ixArr[k] = ix;
        iyArr[k] = iy;
        gxx += ix * ix;
        gxy += ix * iy;
        gyy += iy * iy;
        k++;
      }
    }

    const det = gxx * gyy - gxy * gxy;
    if (det < 800) return null; // Flat low-texture patch

    let cx = gx;
    let cy = gy;
    let errSq = 0;

    for (let iter = 0; iter < 4; iter++) {
      if (cx < r + 2 || cx >= w - r - 2 || cy < r + 2 || cy >= h - r - 2) return null;
      let bx = 0;
      let by = 0;
      errSq = 0;
      k = 0;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const diff = this._sample(imgB, cx + dx, cy + dy) - tpl[k];
          errSq += diff * diff;
          bx += ixArr[k] * diff;
          by += iyArr[k] * diff;
          k++;
        }
      }
      const stepX = -(gyy * bx - gxy * by) / det;
      const stepY = -(gxx * by - gxy * bx) / det;
      if (!Number.isFinite(stepX) || !Number.isFinite(stepY)) return null;
      cx += stepX;
      cy += stepY;
      if (stepX * stepX + stepY * stepY < 0.0025) break;
    }

    // Reject poor intensity match (occlusion / motion blur)
    const rmse = Math.sqrt(errSq / 49);
    if (rmse > 26) return null;
    if (Math.hypot(cx - gx, cy - gy) > 10) return null;
    return { x: cx, y: cy };
  }

  _trackPair(x, y, gx, gy) {
    const klt = this._klt;
    if (klt) {
      try {
        if (!klt.track_pair(this.prevGray === klt.first ? 0 : 1, x, y, gx, gy)) return null;
        return { x: klt.result[0], y: klt.result[1] };
      } catch {
        // The kernel only reads the two inputs. Retry this point in JS on a trap.
        this._klt = null;
      }
    }
    const fwd = this._trackPatch(this.prevGray, this.currGray, x, y, gx, gy);
    if (!fwd) return null;
    const bwd = this._trackPatch(this.currGray, this.prevGray, fwd.x, fwd.y, x, y);
    if (!bwd || Math.hypot(bwd.x - x, bwd.y - y) > 0.9) return null;
    return fwd;
  }

  /**
   * Detect crisp Shi-Tomasi corners mostly in the lower 70% of the frame (floor / ground region).
   */
  _seedFeatures(gray) {
    const w = this.w;
    const h = this.h;
    const candidates = [];
    const yStart = Math.floor(h * 0.28);
    const yEnd = h - 7;
    const xStart = 7;
    const xEnd = w - 7;

    for (let y = yStart; y < yEnd; y += 4) {
      const row = y * w;
      for (let x = xStart; x < xEnd; x += 4) {
        // Compute 3x3 structure tensor minimum eigenvalue approximation
        let sxx = 0;
        let sxy = 0;
        let syy = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const r = (y + dy) * w;
          for (let dx = -1; dx <= 1; dx++) {
            const idx = r + x + dx;
            const ix = (gray[idx + 1] - gray[idx - 1]) * 0.5;
            const iy = (gray[idx + w] - gray[idx - w]) * 0.5;
            sxx += ix * ix;
            sxy += ix * iy;
            syy += iy * iy;
          }
        }
        const trace = sxx + syy;
        const det = sxx * syy - sxy * sxy;
        const disc = Math.sqrt(Math.max(0, trace * trace - 4 * det));
        const minEig = 0.5 * (trace - disc);
        if (minEig > 260) {
          candidates.push({ x, y, score: minEig });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    const minDistSq = 12 * 12;
    for (let i = 0; i < candidates.length && this.features.length < this.maxFeatures; i++) {
      const c = candidates[i];
      let tooClose = false;
      for (let j = 0; j < this.features.length; j++) {
        const f = this.features[j];
        const dx = f.x - c.x;
        const dy = f.y - c.y;
        if (dx * dx + dy * dy < minDistSq) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) {
        this.features.push({ x: c.x, y: c.y, age: 0 });
      }
    }
  }

  /**
   * Predict where pixel (x, y) in frame prev moves in frame curr due to pure camera rotation qPrev -> qCurr.
   */
  _predictRotatedPixel(x, y, qRel, tanHalfH, tanHalfV) {
    const ndcX = (x / this.w) * 2 - 1;
    const ndcY = 1 - (y / this.h) * 2;
    const v = qRot(qRel, ndcX * tanHalfH, ndcY * tanHalfV, -1);
    if (v.z >= -0.05) return null;
    const nx = v.x / -v.z / tanHalfH;
    const ny = v.y / -v.z / tanHalfV;
    return {
      x: (nx * 0.5 + 0.5) * this.w,
      y: (0.5 - ny * 0.5) * this.h,
    };
  }

  /**
   * Intersect a camera pixel ray with the horizontal ground plane y = 0 from camera height H.
   */
  _unprojectToGround(x, y, quat, eyeHeight, tanHalfH, tanHalfV) {
    const ndcX = (x / this.w) * 2 - 1;
    const ndcY = 1 - (y / this.h) * 2;
    const d = qRot(quat, ndcX * tanHalfH, ndcY * tanHalfV, -1);
    // Only accept rays clearly pointing downward onto the floor (avoids horizon infinity amplification)
    if (d.y > -0.14) return null;
    const t = eyeHeight / -d.y;
    // Cap max ground distance at 16m so distant noisy rays don't blow up translation estimates
    if (t > 16 || t < 0.35) return null;
    return {
      east: d.x * t,
      north: -d.z * t,
    };
  }

  _recordQuat(now, currQuat) {
    const qCopy = { x: currQuat.x, y: currQuat.y, z: currQuat.z, w: currQuat.w };
    const hist = this._quatHistory;
    hist.push({ at: now, q: qCopy });
    while (hist.length > 24 || (hist.length > 2 && now - hist[0].at > 320)) {
      hist.shift();
    }
  }

  /**
   * Interpolate quaternion at arbitrary timestamp `targetAt` on the same performance.now() clock.
   */
  _sampleQuatAt(targetAt) {
    const hist = this._quatHistory;
    if (!hist.length) return null;
    if (hist.length === 1 || targetAt <= hist[0].at) return hist[0].q;
    const last = hist[hist.length - 1];
    if (targetAt >= last.at) return last.q;
    for (let i = hist.length - 2; i >= 0; i--) {
      const a = hist[i];
      const b = hist[i + 1];
      if (targetAt >= a.at && targetAt <= b.at && b.at > a.at) {
        return qSlerp(a.q, b.q, (targetAt - a.at) / (b.at - a.at));
      }
    }
    return last.q;
  }

  /**
   * Median pixel residual between observed KLT matches and pure-rotation predictions
   * for a given (latencyMs, fovDeg) candidate pair.
   */
  _rotationResidual(pairs, prevAt, currAt, latencyMs, fovDeg, screenAspect) {
    const qP = this._sampleQuatAt(prevAt - latencyMs);
    const qC = this._sampleQuatAt(currAt - latencyMs);
    if (!qP || !qC) return Infinity;
    const qRel = qMul(qConj(qC), qP);
    const tanHalfV = Math.tan((fovDeg * DEG2RAD) * 0.5);
    const tanHalfH = tanHalfV * screenAspect;
    const errs = [];
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i];
      const pred = this._predictRotatedPixel(p.fx, p.fy, qRel, tanHalfH, tanHalfV);
      if (!pred) continue;
      errs.push(Math.hypot(p.nx - pred.x, p.ny - pred.y));
    }
    return errs.length >= 6 ? median(errs) : Infinity;
  }

  /**
   * Online self-calibration of camera shutter latency (0..120ms) and effective video vertical FOV (38..76deg)
   * using real tracked corners during natural phone rotations!
   */
  _calibrateLatencyAndFov(pairs, prevAt, currAt, screenAspect) {
    if (pairs.length < 8 || this._quatHistory.length < 4) return;

    // 1) Coordinate-descent step on videoLatencyMs (±10ms probe, gentle ±2.5ms update)
    const L = this.videoLatencyMs;
    const F = this.calibratedFovDeg;
    const eMid = this._rotationResidual(pairs, prevAt, currAt, L, F, screenAspect);
    if (!Number.isFinite(eMid)) return;

    const lLow = Math.max(0, L - 10);
    const lHigh = Math.min(120, L + 10);
    const eLow = lLow < L ? this._rotationResidual(pairs, prevAt, currAt, lLow, F, screenAspect) : Infinity;
    const eHigh = lHigh > L ? this._rotationResidual(pairs, prevAt, currAt, lHigh, F, screenAspect) : Infinity;

    if (eLow + 0.035 < eMid && eLow <= eHigh) {
      this.videoLatencyMs = Math.max(0, L - 2.5);
    } else if (eHigh + 0.035 < eMid && eHigh < eLow) {
      this.videoLatencyMs = Math.min(120, L + 2.5);
    }

    // 2) Coordinate-descent step on calibratedFovDeg (±3deg probe, gentle ±0.8deg update)
    const fLow = Math.max(38, F - 3);
    const fHigh = Math.min(76, F + 3);
    const eCur = this._rotationResidual(pairs, prevAt, currAt, this.videoLatencyMs, F, screenAspect);
    const eFLow = fLow < F ? this._rotationResidual(pairs, prevAt, currAt, this.videoLatencyMs, fLow, screenAspect) : Infinity;
    const eFHigh = fHigh > F ? this._rotationResidual(pairs, prevAt, currAt, this.videoLatencyMs, fHigh, screenAspect) : Infinity;

    if (eFLow + 0.035 < eCur && eFLow <= eFHigh) {
      this.calibratedFovDeg = Math.max(38, F - 0.8);
    } else if (eFHigh + 0.035 < eCur && eFHigh < eFLow) {
      this.calibratedFovDeg = Math.min(76, F + 0.8);
    }
    this._calibrationSamples += 1;
  }

  _rotationResidualWasm(pairCount, prevAt, currAt, latencyMs, fovDeg, screenAspect) {
    const qP = this._sampleQuatAt(prevAt - latencyMs);
    const qC = this._sampleQuatAt(currAt - latencyMs);
    if (!qP || !qC) return Infinity;
    const qRel = qMul(qConj(qC), qP);
    const tanHalfV = Math.tan((fovDeg * DEG2RAD) * 0.5);
    const tanHalfH = tanHalfV * screenAspect;
    return this._klt.rotation_residual(
      pairCount,
      qRel.x,
      qRel.y,
      qRel.z,
      qRel.w,
      tanHalfH,
      tanHalfV
    );
  }

  _calibrateLatencyAndFovWasm(pairCount, prevAt, currAt, screenAspect) {
    if (pairCount < 8 || this._quatHistory.length < 4) return;

    const L = this.videoLatencyMs;
    const F = this.calibratedFovDeg;
    const eMid = this._rotationResidualWasm(pairCount, prevAt, currAt, L, F, screenAspect);
    if (!Number.isFinite(eMid)) return;

    const lLow = Math.max(0, L - 10);
    const lHigh = Math.min(120, L + 10);
    const eLow = lLow < L ? this._rotationResidualWasm(pairCount, prevAt, currAt, lLow, F, screenAspect) : Infinity;
    const eHigh = lHigh > L ? this._rotationResidualWasm(pairCount, prevAt, currAt, lHigh, F, screenAspect) : Infinity;

    if (eLow + 0.035 < eMid && eLow <= eHigh) {
      this.videoLatencyMs = Math.max(0, L - 2.5);
    } else if (eHigh + 0.035 < eMid && eHigh < eLow) {
      this.videoLatencyMs = Math.min(120, L + 2.5);
    }

    const fLow = Math.max(38, F - 3);
    const fHigh = Math.min(76, F + 3);
    const eCur = this._rotationResidualWasm(pairCount, prevAt, currAt, this.videoLatencyMs, F, screenAspect);
    const eFLow = fLow < F ? this._rotationResidualWasm(pairCount, prevAt, currAt, this.videoLatencyMs, fLow, screenAspect) : Infinity;
    const eFHigh = fHigh > F ? this._rotationResidualWasm(pairCount, prevAt, currAt, this.videoLatencyMs, fHigh, screenAspect) : Infinity;

    if (eFLow + 0.035 < eCur && eFLow <= eFHigh) {
      this.calibratedFovDeg = Math.max(38, F - 0.8);
    } else if (eFHigh + 0.035 < eCur && eFHigh < eFLow) {
      this.calibratedFovDeg = Math.min(76, F + 0.8);
    }
    this._calibrationSamples += 1;
  }

  /**
   * Process one camera video frame + current 3D ENU camera quaternion to estimate physical translation.
   */
  update(videoEl, currQuat, vFovDeg = 64, eyeHeight = 1.65) {
    const now = performance.now();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight || !currQuat) {
      this.isLocked = false;
      return { east: this.east, north: this.north, locked: false, inliers: 0 };
    }

    // Always record fresh 60Hz gyro pose even on frames skipped by minIntervalMs!
    this._recordQuat(now, currQuat);

    if (now - this.lastTickAt < this.minIntervalMs) {
      return {
        east: this.east,
        north: this.north,
        locked: now < this._lockedUntil,
        inliers: this.inlierCount,
      };
    }
    const prevFrameAt = this.prevAt;
    const dt = prevFrameAt > 0 ? Math.max(0.01, (now - prevFrameAt) / 1000) : 0.033;
    this.lastTickAt = now;

    // Match CSS `object-fit: cover` crop so pixel geometry matches the visible viewport!
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const screenAspect = (window.innerWidth || 1) / Math.max(1, window.innerHeight || 1);
    const videoAspect = vw / Math.max(1, vh);
    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;
    if (videoAspect > screenAspect) {
      sw = vh * screenAspect;
      sx = (vw - sw) * 0.5;
    } else if (videoAspect < screenAspect) {
      sh = vw / screenAspect;
      sy = (vh - sh) * 0.5;
    }

    try {
      this.ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, this.w, this.h);
    } catch {
      return { east: this.east, north: this.north, locked: false, inliers: 0 };
    }

    const rgba = this.ctx.getImageData(0, 0, this.w, this.h).data;
    const qMatched = this._sampleQuatAt(now - this.videoLatencyMs) || currQuat;
    const qCopy = { x: qMatched.x, y: qMatched.y, z: qMatched.z, w: qMatched.w };

    const klt = this._klt;
    if (klt) {
      if (!this.hasPrev || !this.prevQuat) {
        try {
          const currIdx = this.currGray === klt.first ? 0 : 1;
          klt.rgba.set(rgba);
          klt.rgba_to_gray(currIdx);
          const seeded = klt.seed_features(currIdx, 0);
          this._syncFeaturesFromWasm(seeded);
          this._commitFrame(qCopy, now);
          return { east: this.east, north: this.north, locked: false, inliers: 0 };
        } catch {
          this._klt = null;
        }
      } else {
        const qRelW =
          qCopy.w * this.prevQuat.w +
          qCopy.x * this.prevQuat.x +
          qCopy.y * this.prevQuat.y +
          qCopy.z * this.prevQuat.z;
        const rotAngleRad = 2 * Math.acos(Math.min(1, Math.abs(qRelW)));
        const angSpeedDegPerSec = (rotAngleRad / DEG2RAD) / dt;
        const activeFovDeg = this.calibratedFovDeg || vFovDeg;
        const tanHalfV = Math.tan((activeFovDeg * DEG2RAD) * 0.5);
        const tanHalfH = tanHalfV * screenAspect;
        try {
          const prevIdx = this.prevGray === klt.first ? 0 : 1;
          klt.rgba.set(rgba);
          klt.step_frame(
            prevIdx,
            this.features.length,
            this.prevQuat.x,
            this.prevQuat.y,
            this.prevQuat.z,
            this.prevQuat.w,
            qCopy.x,
            qCopy.y,
            qCopy.z,
            qCopy.w,
            tanHalfH,
            tanHalfV,
            eyeHeight,
            angSpeedDegPerSec
          );
          const res = klt.result;
          const stepEast = res[0];
          const stepNorth = res[1];
          const inliers = res[2];
          const lockedNow = res[3] !== 0;
          const nextFeatureCount = res[4];
          const pairCount = res[5];

          if (prevFrameAt > 0 && angSpeedDegPerSec > 12 && angSpeedDegPerSec < 80 && pairCount >= 8) {
            this._calibrateLatencyAndFovWasm(pairCount, prevFrameAt, now, screenAspect);
          }

          this._syncFeaturesFromWasm(nextFeatureCount);
          this._commitFrame(qCopy, now);

          this.inlierCount = inliers;
          if (lockedNow) {
            this.east += stepEast;
            this.north += stepNorth;
            this.isLocked = true;
            this._lockedUntil = now + 450;
          } else {
            this.isLocked = now < this._lockedUntil;
          }

          return {
            east: this.east,
            north: this.north,
            locked: this.isLocked,
            inliers: this.inlierCount,
          };
        } catch {
          this._klt = null;
        }
      }
    }

    const curr = this.currGray;
    for (let i = 0, p = 0; i < curr.length; i++, p += 4) {
      curr[i] = rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114;
    }

    if (!this.hasPrev || !this.prevQuat) {
      this._commitFrame(qCopy, now);
      this.features = [];
      this._seedFeatures(curr);
      return { east: this.east, north: this.north, locked: false, inliers: 0 };
    }

    // Relative rotation from prev camera frame into curr camera frame: qRel = conj(qCurr) * qPrev
    const qRel = qMul(qConj(qCopy), this.prevQuat);
    const rotAngleRad = 2 * Math.acos(Math.min(1, Math.abs(qRel.w)));
    const angSpeedDegPerSec = (rotAngleRad / DEG2RAD) / dt;

    // Use online self-calibrated effective video FOV (keeps Three.js camera FOV untouched & Bibo always visible!)
    const activeFovDeg = this.calibratedFovDeg || vFovDeg;
    const tanHalfV = Math.tan((activeFovDeg * DEG2RAD) * 0.5);
    const tanHalfH = tanHalfV * screenAspect;

    const nextFeatures = [];
    const trackedPairs = [];
    const dEasts = [];
    const dNorths = [];

    for (let i = 0; i < this.features.length; i++) {
      const f = this.features[i];
      const pred = this._predictRotatedPixel(f.x, f.y, qRel, tanHalfH, tanHalfV);
      if (!pred) continue;

      // Gyro-guided forward KLT and backward consistency check.
      const fwd = this._trackPair(f.x, f.y, pred.x, pred.y);
      if (!fwd) continue;

      nextFeatures.push({ x: fwd.x, y: fwd.y, age: f.age + 1 });
      trackedPairs.push({ fx: f.x, fy: f.y, nx: fwd.x, ny: fwd.y });

      // Intersect both frames' rays onto physical floor plane y = 0 -> pure physical translation!
      const pPrev = this._unprojectToGround(f.x, f.y, this.prevQuat, eyeHeight, tanHalfH, tanHalfV);
      const pCurr = this._unprojectToGround(fwd.x, fwd.y, qCopy, eyeHeight, tanHalfH, tanHalfV);
      if (!pPrev || !pCurr) continue;

      const de = pPrev.east - pCurr.east;
      const dn = pPrev.north - pCurr.north;
      if (Math.hypot(de, dn) < 0.45) {
        dEasts.push(de);
        dNorths.push(dn);
      }
    }

    // Auto-calibrate per-device shutter latency & video FOV during natural smooth phone rotations!
    if (prevFrameAt > 0 && angSpeedDegPerSec > 12 && angSpeedDegPerSec < 80 && trackedPairs.length >= 8) {
      this._calibrateLatencyAndFov(trackedPairs, prevFrameAt, now, screenAspect);
    }

    this.features = nextFeatures;
    if (this.features.length < this.minFeatures) {
      this._seedFeatures(curr);
    }

    this._commitFrame(qCopy, now);

    // Require strong consensus (>= 5 ground features) + reject rapid wrist-whip latency artifacts
    if (dEasts.length >= 5) {
      const medE = median(dEasts);
      const medN = median(dNorths);

      // Compute inlier spread (MAD) so noisy non-planar scenes never inject wild drift
      let inliers = 0;
      let sumE = 0;
      let sumN = 0;
      for (let i = 0; i < dEasts.length; i++) {
        const err = Math.hypot(dEasts[i] - medE, dNorths[i] - medN);
        if (err < 0.085) {
          inliers++;
          sumE += dEasts[i];
          sumN += dNorths[i];
        }
      }

      this.inlierCount = inliers;
      if (inliers >= 4) {
        const stepE = sumE / inliers;
        const stepN = sumN / inliers;
        const stepDist = Math.hypot(stepE, stepN);

        // Attenuate during brisk pans (>18 deg/s) so any residual camera-latency mismatch never causes fake translation
        const whipGain =
          angSpeedDegPerSec > 50
            ? 0
            : angSpeedDegPerSec > 18
              ? 1 - (angSpeedDegPerSec - 18) / 32
              : 1;

        // Tiny 2.5mm noise deadzone prevents stationary drift while preserving slow physical steps!
        if (stepDist > 0.0025 && stepDist < 0.32 && whipGain > 0) {
          this.east += stepE * whipGain;
          this.north += stepN * whipGain;
        }
        this.isLocked = true;
        this._lockedUntil = now + 450;
      } else {
        this.isLocked = now < this._lockedUntil;
      }
    } else {
      this.inlierCount = dEasts.length;
      this.isLocked = now < this._lockedUntil;
    }

    return {
      east: this.east,
      north: this.north,
      locked: this.isLocked,
      inliers: this.inlierCount,
    };
  }
}
