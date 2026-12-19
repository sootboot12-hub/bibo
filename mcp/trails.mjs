import QRCode from 'qrcode';
import { z } from 'zod';
import {
  bearingDeg, decodeTrailFromHash, densifyRoute, encodeTrailToHash, haversineDistance,
} from '../js/geo.js';

export const position = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export const checkpoint = position.extend({
  label: z.string().trim().max(80).nullish(),
});
const trail = z.object({
  mode: z.enum(['custom', 'route']),
  checkpoints: z.array(checkpoint).min(1).max(32),
});

export function inspectTrail(input) {
  // Never request the supplied URL. The browser game stores the data in the fragment.
  const url = new URL(input, 'https://bibo.run/');
  if ((!input.startsWith('#trail=') && !input.startsWith('https://')) ||
      url.origin !== 'https://bibo.run' || url.username || url.password ||
      !['/', '/index.html'].includes(url.pathname)) {
    throw new Error('Expected a https://bibo.run/ trail link or #trail= fragment.');
  }
  const parsed = trail.safeParse(decodeTrailFromHash(url.hash));
  if (!parsed.success) throw new Error('Invalid Bibo trail. Use 1–32 valid checkpoints.');
  const { mode, checkpoints } = parsed.data;
  const legs = checkpoints.slice(1).map((end, i) => {
    const start = checkpoints[i];
    if (Math.abs(start.lng - end.lng) > 180) {
      throw new Error('The game cannot interpolate across the antimeridian.');
    }
    const meters = haversineDistance(start, end);
    if (!Number.isFinite(meters)) throw new Error('Invalid distance between checkpoints.');
    return { meters, bearingDeg: bearingDeg(start, end) };
  });
  const distance = legs.reduce((sum, leg) => sum + leg.meters, 0);
  // Bound interpolation before calling the game's 22 m custom trail densifier.
  if (distance > 50000) throw new Error('Use a trail of at most 50 km between checkpoints.');
  const milestones = checkpoints.map(point => ({ ...point, isMilestone: true }));
  return {
    mode, checkpoints,
    straightLineMeters: Math.round(distance),
    legs: legs.map(leg => ({
      meters: Math.round(leg.meters),
      bearingDeg: leg.meters ? Math.round(leg.bearingDeg) % 360 : null,
    })),
    orbCount: mode === 'custom' ? densifyRoute(milestones, 22).length : null,
    note: mode === 'custom'
      ? 'Straight segments between checkpoints only. Check access and obstacles before playing.'
      : 'Walking route and orb count depend on the player position and routing service when opened.',
  };
}

export async function createTrail(mode, points, qr) {
  const { checkpoints } = trail.parse({ mode, checkpoints: points });
  const url = 'https://bibo.run/' + encodeTrailToHash(mode, checkpoints);
  // Inspect the rounded coordinates the actual game will receive.
  const result = { url, ...inspectTrail(url) };
  const content = [];
  if (qr && url.length <= 2000) {
    const png = await QRCode.toBuffer(url, { errorCorrectionLevel: 'M', scale: 5, margin: 4 });
    content.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  } else if (qr) {
    result.qrNote = 'Link too long for the QR code. Shorten labels or use fewer checkpoints.';
  }
  content.unshift({ type: 'text', text: JSON.stringify(result) });
  return { content, structuredContent: result };
}
