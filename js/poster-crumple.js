// bibo.run — Physical Missing Poster Crumple-Into-Garbage-Ball & Drop Reveal
// Wraps the full-size first-page Missing Poster inward with dynamic paper folds,
// crossfades smoothly through the 4-frame hand-inked Nano Banana crumpled garbage ball,
// gives two tactile crunches, and drops it off-screen with gravity to reveal live Bibo & AR!

const SHEET_URL = './assets/art/poster-crumple-ball.jpg?v=1';

let _loadPromise = null;
let _frames = null; // [frame0HalfFold, frame1Wad, frame2BallA, frame3BallB]
let _shadowCanvas = null;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function getSoftShadowCanvas() {
  if (_shadowCanvas) return _shadowCanvas;
  const size = 96;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(size * 0.5, size * 0.5, size * 0.08, size * 0.5, size * 0.5, size * 0.5);
  grad.addColorStop(0, 'rgba(20, 25, 20, 0.36)');
  grad.addColorStop(0.55, 'rgba(20, 25, 20, 0.16)');
  grad.addColorStop(1, 'rgba(20, 25, 20, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  _shadowCanvas = c;
  return c;
}

function isMagentaBg(r, g, b) {
  const minRB = r < b ? r : b;
  const magentaExcess = minRB - g;
  return magentaExcess > 46 && r > 125 && b > 125 && g < 148;
}

function sliceCrumpleCell(img, col, row, cols = 2, rows = 2) {
  const cellW = Math.floor(img.naturalWidth / cols);
  const cellH = Math.floor(img.naturalHeight / rows);
  const insetX = Math.floor(cellW * 0.015);
  const insetY = Math.floor(cellH * 0.015);
  const sw = cellW - insetX * 2;
  const sh = cellH - insetY * 2;

  const size = 320;
  const work = document.createElement('canvas');
  work.width = size;
  work.height = size;
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, col * cellW + insetX, row * cellH + insetY, sw, sh, 0, 0, size, size);

  const imgData = ctx.getImageData(0, 0, size, size);
  const d = imgData.data;
  const total = size * size;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const tryPush = (idx) => {
    if (visited[idx]) return;
    const p = idx * 4;
    if (isMagentaBg(d[p], d[p + 1], d[p + 2])) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < size; x++) {
    tryPush(x);
    tryPush((size - 1) * size + x);
  }
  for (let y = 0; y < size; y++) {
    tryPush(y * size);
    tryPush(y * size + (size - 1));
  }

  while (head < tail) {
    const idx = queue[head++];
    d[idx * 4 + 3] = 0;
    const x = idx % size;
    const y = (idx - x) / size;
    if (x > 0) tryPush(idx - 1);
    if (x < size - 1) tryPush(idx + 1);
    if (y > 0) tryPush(idx - size);
    if (y < size - 1) tryPush(idx + size);
  }

  // Anti-aliased 1px edge de-fringe + tight content bounding box
  let minX = size;
  let minY = size;
  let maxX = 0;
  let maxY = 0;

  for (let y = 1; y < size - 1; y++) {
    const rowOff = y * size;
    for (let x = 1; x < size - 1; x++) {
      const idx = rowOff + x;
      const p = idx * 4;
      if (d[p + 3] === 0) continue;

      const r = d[p];
      const g = d[p + 1];
      const b = d[p + 2];
      const minRB = r < b ? r : b;
      const magExcess = minRB - g;

      const touchesTransparent =
        d[(idx - 1) * 4 + 3] === 0 ||
        d[(idx + 1) * 4 + 3] === 0 ||
        d[(idx - size) * 4 + 3] === 0 ||
        d[(idx + size) * 4 + 3] === 0;

      if (touchesTransparent && magExcess > 18) {
        const t = Math.min(1, (magExcess - 18) / 52);
        d[p + 3] = Math.round(255 * (1 - t * 0.88));
        const cap = Math.min(r, b, g + 14);
        d[p] = Math.min(r, cap);
        d[p + 2] = Math.min(b, cap);
      }

      if (d[p + 3] > 28) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);

  const out = document.createElement('canvas');
  out.width = size;
  out.height = size;
  const octx = out.getContext('2d');
  if (maxX > minX && maxY > minY) {
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const maxSide = Math.max(bw, bh);
    const pad = Math.round(size * 0.05);
    const target = size - pad * 2;
    const scale = target / maxSide;
    const dw = Math.round(bw * scale);
    const dh = Math.round(bh * scale);
    const dx = Math.round((size - dw) / 2);
    const dy = Math.round((size - dh) / 2);
    octx.drawImage(work, minX, minY, bw, bh, dx, dy, dw, dh);
  } else {
    octx.drawImage(work, 0, 0);
  }
  return out;
}

function yieldFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Preload & chroma-key the 2x2 crumpled paper ball sprite sheet right on page boot,
 * yielding briefly between cells so boot never stutters and tapping FIND HER launches
 * immediately at 60fps with decoded frames ready.
 */
export function preloadPosterCrumple() {
  if (_frames) return Promise.resolve(_frames);
  if (_loadPromise) return _loadPromise;
  _loadPromise = loadImage(SHEET_URL)
    .then(async (img) => {
      const f0 = sliceCrumpleCell(img, 0, 0, 2, 2);
      await yieldFrame();
      const f1 = sliceCrumpleCell(img, 1, 0, 2, 2);
      await yieldFrame();
      const f2 = sliceCrumpleCell(img, 0, 1, 2, 2);
      await yieldFrame();
      const f3 = sliceCrumpleCell(img, 1, 1, 2, 2);
      _frames = [f0, f1, f2, f3];
      return _frames;
    })
    .catch(() => {
      _loadPromise = null;
      return null;
    });
  return _loadPromise;
}

function drawProceduralPaperBall(ctx, radius, stage = 2) {
  const verts = stage === 0 ? 7 : stage === 1 ? 9 : 11;
  ctx.beginPath();
  for (let i = 0; i < verts; i++) {
    const a = (i / verts) * Math.PI * 2;
    const jitter = 0.84 + 0.18 * Math.sin(i * 2.7 + stage * 1.9);
    const r = radius * jitter;
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = '#f4eee2';
  ctx.fill();
  ctx.lineWidth = Math.max(2.5, radius * 0.055);
  ctx.strokeStyle = '#141914';
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Printed poster scraps peeking on crumpled facets
  const accents = [
    { x: -0.28, y: -0.22, w: 0.34, h: 0.24, c: '#ff4d1a' },
    { x: 0.12, y: 0.14, w: 0.32, h: 0.22, c: '#f4b400' },
    { x: -0.18, y: 0.22, w: 0.26, h: 0.2, c: '#6ca6e8' },
  ];
  for (const a of accents) {
    ctx.fillStyle = a.c;
    ctx.beginPath();
    ctx.moveTo(a.x * radius, a.y * radius);
    ctx.lineTo((a.x + a.w) * radius, (a.y - 0.08) * radius);
    ctx.lineTo((a.x + a.w * 0.7) * radius, (a.y + a.h) * radius);
    ctx.closePath();
    ctx.fill();
  }

  // Hand-inked internal crease ridges
  ctx.strokeStyle = '#141914';
  ctx.lineWidth = Math.max(1.8, radius * 0.032);
  ctx.beginPath();
  ctx.moveTo(-radius * 0.55, -radius * 0.2);
  ctx.lineTo(radius * 0.05, -radius * 0.05);
  ctx.lineTo(radius * 0.52, -radius * 0.35);
  ctx.moveTo(-radius * 0.35, radius * 0.45);
  ctx.lineTo(radius * 0.05, -radius * 0.05);
  ctx.lineTo(radius * 0.42, radius * 0.38);
  ctx.stroke();
}

function buildCrumpleClipPath(e) {
  // Pulls 4 corners + 4 mid-edges unevenly inward like hands crushing the poster into a wad!
  const c1x = (e * 17.5).toFixed(1);
  const c1y = (e * 21.0).toFixed(1);
  const m1x = (50 + e * 4.5).toFixed(1);
  const m1y = (e * 13.5).toFixed(1);
  const c2x = (100 - e * 15.5).toFixed(1);
  const c2y = (e * 18.5).toFixed(1);
  const m2x = (100 - e * 11.5).toFixed(1);
  const m2y = (50 + e * 4.0).toFixed(1);
  const c3x = (100 - e * 19.0).toFixed(1);
  const c3y = (100 - e * 17.5).toFixed(1);
  const m3x = (50 - e * 4.0).toFixed(1);
  const m3y = (100 - e * 12.5).toFixed(1);
  const c4x = (e * 14.5).toFixed(1);
  const c4y = (100 - e * 20.5).toFixed(1);
  const m4x = (e * 12.0).toFixed(1);
  const m4y = (50 - e * 3.5).toFixed(1);
  return `polygon(${c1x}% ${c1y}%, ${m1x}% ${m1y}%, ${c2x}% ${c2y}%, ${m2x}% ${m2y}%, ${c3x}% ${c3y}%, ${m3x}% ${m3y}%, ${c4x}% ${c4y}%, ${m4x}% ${m4y}%)`;
}

function smoothstep(t) {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

/**
 * Runs the physical 3-stage Missing Poster -> Crumpled Garbage Ball -> Gravity Drop animation
 * right over the live AR camera / WebXR Bibo stage.
 *
 * Uses a capped virtual animation clock anchored on the first painted frame and supports an
 * external frame driver (`registerFrameHook`) so WebXR sessions (where `window.requestAnimationFrame`
 * is paused/throttled by Chrome) animate at full native refresh rate and never skip the ball!
 */
export async function playPosterCrumpleDrop({
  splashEl,
  sheetEl,
  foldEl,
  canvasEl,
  registerFrameHook = null,
  onStart = null,
  onBallFormed = null,
  onRevealHud = null,
}) {
  if (!splashEl || !sheetEl || !canvasEl) {
    if (onStart) onStart();
    if (onBallFormed) onBallFormed();
    if (onRevealHud) onRevealHud();
    if (splashEl) splashEl.classList.add('hidden');
    return;
  }

  // Wait briefly if preload is nearly finished so we never pop mid-animation
  if (!_frames) {
    await Promise.race([
      preloadPosterCrumple(),
      new Promise((resolve) => setTimeout(resolve, 220)),
    ]);
  }

  return new Promise((resolve) => {
    const W = Math.max(320, window.innerWidth || 390);
    const H = Math.max(480, window.innerHeight || 844);
    const minDim = Math.min(W, H);
    // Cap DPR at 1.5 for crisp paper edges with ~44% less fill-rate load on high-DPI phones
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);

    canvasEl.width = Math.round(W * dpr);
    canvasEl.height = Math.round(H * dpr);
    canvasEl.classList.remove('hidden');
    const ctx = canvasEl.getContext('2d');
    const shadowSprite = getSoftShadowCanvas();

    splashEl.classList.add('is-crumpling');

    // Comic crunch sparks & torn paper scraps
    const scraps = [];
    const lines = [];
    const scrapPalette = ['#f4eee2', '#fffdf8', '#ff4d1a', '#f4b400', '#6ca6e8'];

    const spawnCrunchBurst = (cx, cy, radius, countScraps, countLines) => {
      for (let i = 0; i < countScraps; i++) {
        const ang = (i / countScraps) * Math.PI * 2 + (Math.random() - 0.5) * 0.65;
        const spd = 140 + Math.random() * 220;
        scraps.push({
          x: cx + Math.cos(ang) * radius * 0.42,
          y: cy + Math.sin(ang) * radius * 0.42,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 95,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 14,
          w: 7 + Math.random() * 8,
          h: 5 + Math.random() * 6,
          color: scrapPalette[i % scrapPalette.length],
          life: 0,
          maxLife: 0.5 + Math.random() * 0.25,
        });
      }
      for (let i = 0; i < countLines; i++) {
        const ang = (i / countLines) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
        lines.push({
          cx,
          cy,
          ang,
          r0: radius * 0.58,
          len: 16 + Math.random() * 18,
          color: i % 3 === 0 ? '#ff4d1a' : '#141914',
          life: 0,
          maxLife: 0.2,
        });
      }
    };

    // Stage timestamps on capped animation clock (ms) — guaranteed never skipped!
    const T_WRAP_END = 300;
    const T_CRUNCH1_END = 470;
    const T_CRUNCH2_END = 640;
    const T_MAX = 1550;
    const CROSSFADE_MS = 75;

    // Ball physics state (activated at T_CRUNCH2_END)
    const cx0 = W * 0.5;
    const cy0 = H * 0.49;
    const ballBaseSize = Math.max(138, Math.min(188, minDim * 0.41));

    let ballX = cx0;
    let ballY = cy0;
    let ballVx = 62;
    let ballVy = -350; // Crisp upward anticipation toss before gravity drop!
    const GRAVITY = 3650;
    let ballRotDeg = -10;
    const DROP_ROT_VEL = 590;

    let started = false;
    let lastTs = null;
    let elapsed = 0;
    let firedCrunch1 = false;
    let firedCrunch2 = false;
    let firedHud = false;
    let finished = false;
    let unregisterHook = null;
    let rafId = 0;
    let safetyTimer = 0;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      if (unregisterHook) {
        try {
          unregisterHook();
        } catch {
          // ignore
        }
        unregisterHook = null;
      }
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = 0;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
      canvasEl.classList.add('hidden');
      splashEl.classList.add('hidden');
      splashEl.classList.remove('is-crumpling');
      sheetEl.style.clipPath = '';
      sheetEl.style.transform = '';
      sheetEl.style.opacity = '';
      sheetEl.style.borderRadius = '';
      if (foldEl) foldEl.style.opacity = '';
      if (!firedHud && onRevealHud) {
        firedHud = true;
        onRevealHud();
      }
      resolve();
    };

    // Fast pre-baked soft shadow + sprite draw (no CPU ctx.shadowBlur!)
    const drawShadow = (x, y, drawSize, scaleX, scaleY, alpha = 1) => {
      if (alpha <= 0.01) return;
      const sw = drawSize * 1.06 * scaleX;
      const sh = drawSize * 0.94 * scaleY;
      ctx.save();
      ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
      ctx.drawImage(shadowSprite, x - sw * 0.5, y - sh * 0.5 + drawSize * 0.08, sw, sh);
      ctx.restore();
    };

    const drawSpriteOnly = (frameIdx, x, y, drawSize, rotDeg, scaleX, scaleY, alpha = 1) => {
      if (alpha <= 0.005) return;
      ctx.save();
      ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
      ctx.translate(x, y);
      ctx.rotate((rotDeg * Math.PI) / 180);
      ctx.scale(scaleX, scaleY);

      if (_frames && _frames[frameIdx]) {
        ctx.drawImage(_frames[frameIdx], -drawSize * 0.5, -drawSize * 0.5, drawSize, drawSize);
      } else {
        drawProceduralPaperBall(ctx, drawSize * 0.44, Math.min(2, frameIdx));
      }
      ctx.restore();
    };

    const drawMorphedSprite = (fromIdx, toIdx, blend, x, y, drawSize, rotDeg, scaleX, scaleY, alpha = 1) => {
      drawShadow(x, y, drawSize, scaleX, scaleY, alpha);
      const b = smoothstep(blend);
      if (fromIdx === toIdx || b >= 0.995) {
        drawSpriteOnly(toIdx, x, y, drawSize, rotDeg, scaleX, scaleY, alpha);
      } else if (b <= 0.005) {
        drawSpriteOnly(fromIdx, x, y, drawSize, rotDeg, scaleX, scaleY, alpha);
      } else {
        drawSpriteOnly(fromIdx, x, y, drawSize, rotDeg, scaleX, scaleY, alpha * (1 - b));
        drawSpriteOnly(toIdx, x, y, drawSize, rotDeg, scaleX, scaleY, alpha * b);
      }
    };

    const renderStep = (now) => {
      if (finished) return;
      const ts = typeof now === 'number' && Number.isFinite(now) ? now : performance.now();

      let stepMs = 0;
      if (!started) {
        started = true;
        lastTs = ts;
        elapsed = 0;
        if (onStart) onStart();
      } else {
        // Cap per-frame progression at 34ms (~30fps floor) so WebXR/camera hitches never skip stages!
        const rawDtMs = ts - lastTs;
        stepMs = rawDtMs > 0 ? Math.min(34, Math.max(4, rawDtMs)) : 16;
        lastTs = ts;
        elapsed += stepMs;
      }

      const frameDt = stepMs / 1000;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // --- STAGE 1: DOM Poster corners pull inward & crease into crumpled wad ---
      if (elapsed < T_WRAP_END) {
        const p = Math.min(1, elapsed / T_WRAP_END);
        const e = smoothstep(p);

        const sx = 1 - 0.56 * e;
        const sy = 1 - 0.62 * e;
        const rotZ = -13 * e;
        const rotX = 16 * Math.sin(p * Math.PI);
        const rotY = -14 * Math.sin(p * Math.PI);

        sheetEl.style.clipPath = buildCrumpleClipPath(e);
        sheetEl.style.transform = `translate3d(0, ${Math.round(e * -10)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)}) rotateZ(${rotZ.toFixed(1)}deg) rotateX(${rotX.toFixed(1)}deg) rotateY(${rotY.toFixed(1)}deg)`;
        if (foldEl) {
          foldEl.style.opacity = String(Math.min(1, p * 1.75).toFixed(3));
        }

        // Seamless crossfade into Frame 0 (half-crumpled poster) across final 52% of Stage 1
        if (p > 0.48) {
          const be = smoothstep((p - 0.48) / 0.52);
          sheetEl.style.opacity = String((1 - be).toFixed(3));
          const size0 = minDim * (0.74 - 0.16 * be);
          drawMorphedSprite(
            0,
            0,
            1,
            cx0,
            cy0 - 6,
            size0,
            -13 - 5 * be,
            1 + 0.06 * (1 - be),
            1 - 0.05 * (1 - be),
            be
          );
        }
      } else {
        if (sheetEl.style.opacity !== '0') {
          sheetEl.style.opacity = '0';
        }

        // --- STAGE 2A: First Crunch -> Crossfade Frame 0 -> Frame 1 (Paper Wad) ---
        if (elapsed < T_CRUNCH1_END) {
          const stageMs = elapsed - T_WRAP_END;
          const u = Math.min(1, stageMs / (T_CRUNCH1_END - T_WRAP_END));
          if (!firedCrunch1) {
            firedCrunch1 = true;
            spawnCrunchBurst(cx0, cy0, minDim * 0.25, 6, 7);
          }
          const size1 = minDim * (0.58 - 0.13 * smoothstep(u));
          const pulse = Math.sin(u * Math.PI);
          const sx = 1 + 0.16 * pulse;
          const sy = 1 - 0.14 * pulse;
          const rot = -18 + 32 * smoothstep(u);
          const blend01 = Math.min(1, stageMs / CROSSFADE_MS);
          drawMorphedSprite(0, 1, blend01, cx0, cy0, size1, rot, sx, sy, 1);
        }
        // --- STAGE 2B: Second Tight Squeeze -> Crossfade Frame 1 -> Frame 2 (Compact Ball) ---
        else if (elapsed < T_CRUNCH2_END) {
          const stageMs = elapsed - T_CRUNCH1_END;
          const u = Math.min(1, stageMs / (T_CRUNCH2_END - T_CRUNCH1_END));
          if (!firedCrunch2) {
            firedCrunch2 = true;
            spawnCrunchBurst(cx0, cy0, ballBaseSize * 0.62, 7, 9);
            if (onBallFormed) onBallFormed();
          }
          const easeOut = 1 - (1 - u) * (1 - u);
          const size2 = minDim * 0.45 + (ballBaseSize - minDim * 0.45) * easeOut;
          const pulse = Math.sin(u * Math.PI);
          const sx = 1 - 0.17 * pulse;
          const sy = 1 + 0.15 * pulse;
          const rot = 14 - 24 * smoothstep(u);
          const blend12 = Math.min(1, stageMs / CROSSFADE_MS);
          drawMorphedSprite(1, 2, blend12, cx0, cy0, size2, rot, sx, sy, 1);
        }
        // --- STAGE 3: Gravity Release Drop Off Bottom Edge -> Reveal Bibo & Game! ---
        else {
          const dropMs = elapsed - T_CRUNCH2_END;
          if (!firedHud && dropMs >= 95) {
            firedHud = true;
            if (onRevealHud) onRevealHud();
          }

          ballVy += GRAVITY * frameDt;
          ballX += ballVx * frameDt;
          ballY += ballVy * frameDt;
          ballRotDeg += DROP_ROT_VEL * frameDt;

          const fallProg = Math.min(1, Math.max(0, (ballY - cy0) / Math.max(240, H * 0.65)));
          const dropScale = 1 - 0.24 * fallProg;
          const speedRatio = Math.min(1, Math.max(0, ballVy / 2100));
          const sx = dropScale * (1 - 0.09 * speedRatio);
          const sy = dropScale * (1 + 0.11 * speedRatio);

          if (ballVy > 160) {
            ctx.save();
            ctx.strokeStyle = 'rgba(244, 238, 226, 0.72)';
            ctx.lineWidth = 3;
            ctx.lineCap = 'round';
            const streakLen = 22 + speedRatio * 46;
            for (const dx of [-ballBaseSize * 0.28, 0, ballBaseSize * 0.28]) {
              const topY = ballY - ballBaseSize * 0.42 - streakLen * (dx === 0 ? 1.15 : 0.78);
              const botY = ballY - ballBaseSize * 0.36;
              ctx.beginPath();
              ctx.moveTo(ballX + dx, topY);
              ctx.lineTo(ballX + dx, botY);
              ctx.stroke();
            }
            ctx.restore();
          }

          // Smoothly alternate between Frame 2 & Frame 3 as the ball tumbles!
          const tumblePhase = (dropMs / 95) % 2;
          const tumbleBlend = tumblePhase < 1 ? tumblePhase : 2 - tumblePhase;
          drawMorphedSprite(2, 3, tumbleBlend, ballX, ballY, ballBaseSize, ballRotDeg, sx, sy, 1);

          if (ballY > H + ballBaseSize * 0.95) {
            cleanup();
            return;
          }
        }
      }

      // Render & update comic crunch lines
      for (let i = lines.length - 1; i >= 0; i--) {
        const ln = lines[i];
        ln.life += frameDt;
        if (ln.life >= ln.maxLife) {
          lines.splice(i, 1);
          continue;
        }
        const k = ln.life / ln.maxLife;
        const rStart = ln.r0 + k * 24;
        const rEnd = rStart + ln.len * (1 - k * 0.5);
        ctx.save();
        ctx.globalAlpha = 1 - k;
        ctx.strokeStyle = ln.color;
        ctx.lineWidth = 3.2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(ln.cx + Math.cos(ln.ang) * rStart, ln.cy + Math.sin(ln.ang) * rStart);
        ctx.lineTo(ln.cx + Math.cos(ln.ang) * rEnd, ln.cy + Math.sin(ln.ang) * rEnd);
        ctx.stroke();
        ctx.restore();
      }

      // Render & update fluttering torn paper scraps
      for (let i = scraps.length - 1; i >= 0; i--) {
        const s = scraps[i];
        s.life += frameDt;
        if (s.life >= s.maxLife) {
          scraps.splice(i, 1);
          continue;
        }
        s.vy += 880 * frameDt;
        s.vx *= 0.965;
        s.x += s.vx * frameDt;
        s.y += s.vy * frameDt;
        s.rot += s.vrot * frameDt;
        const fade = 1 - s.life / s.maxLife;

        ctx.save();
        ctx.globalAlpha = Math.min(1, fade * 1.4);
        ctx.translate(s.x, s.y);
        ctx.rotate(s.rot);
        ctx.fillStyle = s.color;
        ctx.strokeStyle = '#141914';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(-s.w * 0.5, -s.h * 0.45);
        ctx.lineTo(s.w * 0.5, -s.h * 0.2);
        ctx.lineTo(s.w * 0.3, s.h * 0.5);
        ctx.lineTo(-s.w * 0.45, s.h * 0.3);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      if (elapsed >= T_MAX) {
        cleanup();
      }
    };

    // Hard wall-clock safety net only in case the tab is backgrounded mid-animation
    safetyTimer = setTimeout(cleanup, 3600);

    if (typeof registerFrameHook === 'function') {
      unregisterHook = registerFrameHook(renderStep);
    } else {
      const rafLoop = (ts) => {
        renderStep(ts);
        if (!finished) {
          rafId = requestAnimationFrame(rafLoop);
        }
      };
      rafId = requestAnimationFrame(rafLoop);
    }
  });
}
