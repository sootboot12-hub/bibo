// Paper-Mario style 2D Illustrated Bibo Sprite Loader & Chroma-Key Slicer
// Loads 2x2 Nano Banana sprite sheets, cleanly strips #00FF00 green background with anti-aliased
// edge despill, trims & bottom-aligns each frame so Bibo's boots stand firmly on y = 0!

import * as THREE from 'three';

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

/**
 * Extract one quadrant from a 2x2 sprite sheet, chroma-key out #00FF00 neon green,
 * suppress green fringe on outline pixels, and bottom-center the character on a clean 512x512 texture.
 */
function extractChromaKeyFrame(img, col, row) {
  const cellW = Math.floor(img.naturalWidth / 2);
  const cellH = Math.floor(img.naturalHeight / 2);

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = cellW;
  srcCanvas.height = cellH;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  srcCtx.drawImage(
    img,
    col * cellW,
    row * cellH,
    cellW,
    cellH,
    0,
    0,
    cellW,
    cellH
  );

  const imgData = srcCtx.getImageData(0, 0, cellW, cellH);
  const d = imgData.data;

  let minX = cellW;
  let minY = cellH;
  let maxX = 0;
  let maxY = 0;

  for (let y = 0; y < cellH; y++) {
    const rowOff = y * cellW * 4;
    for (let x = 0; x < cellW; x++) {
      const i = rowOff + x * 4;
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];

      // Measure how green-dominant this pixel is compared to max(r, b)
      const rbMax = r > b ? r : b;
      const greenExcess = g - rbMax;

      if (greenExcess > 55 && g > 110) {
        // Pure chroma-key green background -> fully transparent
        d[i + 3] = 0;
      } else if (greenExcess > 18 && g > 75) {
        // Soft anti-aliased edge pixel -> smooth alpha + green despill!
        const t = (greenExcess - 18) / 37; // 0..1
        d[i + 3] = Math.round(255 * (1 - t));
        d[i + 1] = Math.min(g, rbMax + 6);
      } else {
        // Interior character pixel -> subtle despill if JPEG compression bled green onto dark ink
        if (greenExcess > 12) {
          d[i + 1] = Math.min(g, rbMax + 10);
        }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  srcCtx.putImageData(imgData, 0, 0);

  // Render trimmed character bottom-centered on a crisp 512x512 output canvas
  const outSize = 512;
  const outCanvas = document.createElement('canvas');
  outCanvas.width = outSize;
  outCanvas.height = outSize;
  const outCtx = outCanvas.getContext('2d');

  if (maxX > minX && maxY > minY) {
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const pad = 18;
    const scale = Math.min((outSize - pad * 2) / bw, (outSize - pad * 2) / bh);
    const dw = bw * scale;
    const dh = bh * scale;
    const dx = (outSize - dw) * 0.5;
    // Align feet cleanly to bottom (leave tiny 6px pad so bottom ink stroke never clips)
    const dy = outSize - dh - 6;
    outCtx.drawImage(srcCanvas, minX, minY, bw, bh, dx, dy, dw, dh);
  } else {
    outCtx.drawImage(srcCanvas, 0, 0, outSize, outSize);
  }

  const tex = new THREE.CanvasTexture(outCanvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

async function loadSpriteSet(relativeUrl) {
  const url = new URL(relativeUrl, import.meta.url).href;
  const img = await loadImage(url);
  return {
    walkA: extractChromaKeyFrame(img, 0, 0), // Top-Left: walking ahead
    walkB: extractChromaKeyFrame(img, 1, 0), // Top-Right: walking & glancing back smiling
    wait: extractChromaKeyFrame(img, 0, 1),  // Bottom-Left: facing front waving!
    cheer: extractChromaKeyFrame(img, 1, 1), // Bottom-Right: joyful jump cheer!
  };
}

async function loadHitSpriteSet(relativeUrl) {
  const url = new URL(relativeUrl, import.meta.url).href;
  const img = await loadImage(url);
  return [
    extractChromaKeyFrame(img, 0, 0), // Top-Left: bonk impact (cap pops off!)
    extractChromaKeyFrame(img, 1, 0), // Top-Right: stagger recoil backward
    extractChromaKeyFrame(img, 0, 1), // Bottom-Left: spiral dizzy sway
    extractChromaKeyFrame(img, 1, 1), // Bottom-Right: grumpy fist-shake recovery
  ];
}

/**
 * Load Vermilion Bibo, Cobalt Partner Bibo, and Bibo's 4-frame Nano Banana hit reaction sprites.
 */
export async function loadBiboSpriteSets() {
  const [bibo, partner, hit] = await Promise.all([
    loadSpriteSet('../assets/art/bibo-sprites.jpg'),
    loadSpriteSet('../assets/art/bibo-partner-sprites.jpg'),
    loadHitSpriteSet('../assets/art/bibo-hit-sprites.jpg').catch(() => null),
  ]);
  if (hit) {
    bibo.hit = hit;
  }
  return { bibo, partner, hit };
}
