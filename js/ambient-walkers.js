// bibo.run — Ambient Local Walkers (2–4 km ring, realistic walking speed)
// Keeps the world map feeling alive for solo explorers while automatically yielding
// as real multiplayer walkers join. Strictly client-side (never written to Supabase).

export function isAmbientId(id) {
  return typeof id === 'string' && id.startsWith('amb-');
}

const WALKER_PROFILES = [
  { name: 'Kai',   bg: '#f4eee2', hat: '#ff4d1a', shirt: '#1f6e43', skin: '#f2c9a0', style: 'cap',    summits: 4 },
  { name: 'Mina',  bg: '#fff7e0', hat: '#1f6e43', shirt: '#ff4d1a', skin: '#f6d5b8', style: 'beanie', summits: 7 },
  { name: 'Sora',  bg: '#e8f3ec', hat: '#f4b400', shirt: '#141914', skin: '#e8bc92', style: 'visor',  summits: 2 },
  { name: 'Leo',   bg: '#f4eee2', hat: '#141914', shirt: '#f4b400', skin: '#d49e72', style: 'cap',    summits: 5 },
  { name: 'Hana',  bg: '#fef2e8', hat: '#ff4d1a', shirt: '#2b4c7e', skin: '#f5d2b2', style: 'beanie', summits: 3 },
  { name: 'Taro',  bg: '#eef4ea', hat: '#1f6e43', shirt: '#141914', skin: '#e2b488', style: 'cap',    summits: 6 },
  { name: 'Nora',  bg: '#f6f0e2', hat: '#f4b400', shirt: '#1f6e43', skin: '#f4d1b0', style: 'visor',  summits: 1 },
  { name: 'Riku',  bg: '#f2ede0', hat: '#141914', shirt: '#ff4d1a', skin: '#e5b890', style: 'beanie', summits: 8 },
];

function makeWalkerAvatarDataUrl(p) {
  const hatSvg =
    p.style === 'beanie'
      ? `<path d="M22 33 C22 18 42 18 42 33 Z" fill="${p.hat}" stroke="#141914" stroke-width="2.4"/><rect x="20" y="30" width="24" height="5" rx="2" fill="${p.hat}" stroke="#141914" stroke-width="2.2"/><circle cx="32" cy="18" r="3" fill="#f4b400" stroke="#141914" stroke-width="2"/>`
      : p.style === 'visor'
        ? `<path d="M21 31 Q32 23 43 31 L47 34 L19 34 Z" fill="${p.hat}" stroke="#141914" stroke-width="2.2"/>`
        : `<path d="M22 32 C22 20 42 20 42 32 Z" fill="${p.hat}" stroke="#141914" stroke-width="2.4"/><path d="M21 32 L48 32 Q45 36 34 35 L21 34 Z" fill="${p.hat}" stroke="#141914" stroke-width="2.2"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
    <rect width="64" height="64" fill="${p.bg}"/>
    <circle cx="50" cy="14" r="9" fill="#f4b400" opacity="0.35"/>
    <path d="M0 56 L18 36 L34 56 Z" fill="#1f6e43" opacity="0.22"/>
    <path d="M28 56 L48 32 L64 56 Z" fill="#141914" opacity="0.12"/>
    <path d="M15 64 C16 49 24 45 32 45 C40 45 48 49 49 64 Z" fill="${p.shirt}" stroke="#141914" stroke-width="2.6"/>
    <circle cx="32" cy="34" r="11" fill="${p.skin}" stroke="#141914" stroke-width="2.6"/>
    <circle cx="28.5" cy="34.5" r="1.5" fill="#141914"/>
    <circle cx="35.5" cy="34.5" r="1.5" fill="#141914"/>
    <path d="M29 39 Q32 41.5 35 39" fill="none" stroke="#141914" stroke-width="2" stroke-linecap="round"/>
    ${hatSvg}
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function destinationLngLat(lng, lat, distM, bearingRad) {
  const latRad = (lat * Math.PI) / 180;
  const dLat = (distM * Math.cos(bearingRad)) / 111320;
  const cosLat = Math.max(0.15, Math.cos(latRad));
  const dLng = (distM * Math.sin(bearingRad)) / (111320 * cosLat);
  return [lng + dLng, lat + dLat];
}

function bearingRadBetween(a, b) {
  const latMid = ((a[1] + b[1]) / 2) * (Math.PI / 180);
  const dx = (b[0] - a[0]) * Math.cos(latMid);
  const dy = b[1] - a[1];
  return Math.atan2(dx, dy);
}

export function createAmbientWalkers({
  maxWalkers = 5,
  minDistM = 2000,
  maxDistM = 4000,
  haversineM,
} = {}) {
  const safeMinM = Math.max(2000, minDistM);
  const safeMaxM = Math.max(safeMinM + 500, maxDistM);
  const walkers = [];
  let anchorLngLat = null;
  let lastTickMs = 0;

  function pickShuffledProfiles(n) {
    const copy = WALKER_PROFILES.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, n);
  }

  function spawnRing(centerLngLat, areaPeak = null) {
    walkers.length = 0;
    anchorLngLat = [centerLngLat[0], centerLngLat[1]];
    const picked = pickShuffledProfiles(maxWalkers);
    const baseAngle = Math.random() * Math.PI * 2;
    const baseEle = Number.isFinite(areaPeak?.ele) && areaPeak.ele > 40 ? areaPeak.ele : 320;

    picked.forEach((prof, idx) => {
      // Spread evenly around the 2–4 km ring so hikers feel distributed across the area
      const sector = baseAngle + (idx / maxWalkers) * Math.PI * 2 + (Math.random() - 0.5) * 0.45;
      const distM = safeMinM + 200 + Math.random() * (safeMaxM - safeMinM - 400); // ~2.2 – 3.8 km
      const [lng, lat] = destinationLngLat(centerLngLat[0], centerLngLat[1], distM, sector);

      // Realistic human hiking/walking speed: 1.15 – 1.50 m/s (~4.1 – 5.4 km/h)
      const speedMps = 1.15 + Math.random() * 0.35;
      // Start walking mostly tangentially around the ring (never straight into the user)
      const tangentDir = Math.random() < 0.5 ? Math.PI / 2 : -Math.PI / 2;
      const headingRad = sector + tangentDir + (Math.random() - 0.5) * 0.6;
      const now = Date.now();

      walkers.push({
        id: `amb-${idx + 1}-${prof.name.toLowerCase()}`,
        name: prof.name,
        avatarUrl: makeWalkerAvatarDataUrl(prof),
        lng,
        lat,
        speedMps,
        headingRad,
        turnRate: (Math.random() - 0.5) * 0.04,
        nextPlanAt: now + 6000 + Math.random() * 14000,
        pauseUntil: 0,
        summits: prof.summits,
        highestEle: Math.round(baseEle * (0.65 + Math.random() * 0.45)),
        isAmbient: true,
        ts: now,
      });
    });
    lastTickMs = Date.now();
  }

  function ensureSpawned(userLngLat, { areaPeak = null } = {}) {
    if (!Array.isArray(userLngLat) || !Number.isFinite(userLngLat[0]) || !Number.isFinite(userLngLat[1])) {
      return;
    }
    if (!walkers.length || !anchorLngLat) {
      spawnRing(userLngLat, areaPeak);
      return;
    }
    // Re-anchor smoothly if user relocated far away (> 3.5 km from initial ring center)
    if (haversineM(anchorLngLat, userLngLat) > 3500) {
      spawnRing(userLngLat, areaPeak);
    }
  }

  function tick(userLngLat, { realPeerCount = 0, areaPeak = null, nowMs = Date.now() } = {}) {
    if (!Array.isArray(userLngLat) || !Number.isFinite(userLngLat[0]) || !Number.isFinite(userLngLat[1])) {
      return [];
    }
    ensureSpawned(userLngLat, { areaPeak });

    const targetCount = Math.max(0, maxWalkers - Math.max(0, Number(realPeerCount || 0)));
    if (targetCount <= 0) {
      lastTickMs = nowMs;
      return [];
    }

    const dtSec = lastTickMs > 0 ? Math.min(3, Math.max(0.1, (nowMs - lastTickMs) / 1000)) : 0;
    lastTickMs = nowMs;

    const active = walkers.slice(0, targetCount);
    for (let i = 0; i < active.length; i++) {
      const w = active[i];
      if (dtSec > 0) {
        if (nowMs >= w.nextPlanAt) {
          // Occasional brief natural rest (6–14s) or gentle trail bend
          if (w.pauseUntil < nowMs && Math.random() < 0.16) {
            w.pauseUntil = nowMs + 6000 + Math.random() * 8000;
          }
          w.turnRate = (Math.random() - 0.5) * 0.055;
          w.speedMps = 1.12 + Math.random() * 0.4;
          w.nextPlanAt = nowMs + 7000 + Math.random() * 14000;
        }

        if (nowMs >= w.pauseUntil) {
          w.headingRad += w.turnRate * dtSec;

          // First walker gently gravitates toward area peak flank when it's safely inside 2–4 km ring
          if (
            i === 0 &&
            areaPeak &&
            Number.isFinite(areaPeak.lng) &&
            Number.isFinite(areaPeak.lat)
          ) {
            const peakDistFromUser = haversineM(userLngLat, [areaPeak.lng, areaPeak.lat]);
            const distToPeak = haversineM([w.lng, w.lat], [areaPeak.lng, areaPeak.lat]);
            if (peakDistFromUser >= safeMinM + 150 && peakDistFromUser <= safeMaxM - 150 && distToPeak > 180) {
              const toPeak = bearingRadBetween([w.lng, w.lat], [areaPeak.lng, areaPeak.lat]);
              const diff = Math.atan2(Math.sin(toPeak - w.headingRad), Math.cos(toPeak - w.headingRad));
              w.headingRad += diff * Math.min(1, 0.12 * dtSec);
            }
          }

          // Enforce strict 2.0 – 4.0 km distance fence from live user!
          const curDist = haversineM(userLngLat, [w.lng, w.lat]);
          const radialOut = bearingRadBetween(userLngLat, [w.lng, w.lat]);
          if (curDist < safeMinM + 120) {
            // Gently steer away from the 2 km inner boundary
            const diff = Math.atan2(Math.sin(radialOut - w.headingRad), Math.cos(radialOut - w.headingRad));
            w.headingRad += diff * Math.min(1, 0.6 * dtSec);
          } else if (curDist > safeMaxM - 120) {
            // Gently steer back inside the 4 km outer boundary
            const radialIn = radialOut + Math.PI;
            const diff = Math.atan2(Math.sin(radialIn - w.headingRad), Math.cos(radialIn - w.headingRad));
            w.headingRad += diff * Math.min(1, 0.6 * dtSec);
          }

          const stepM = w.speedMps * dtSec;
          const [nlng, nlat] = destinationLngLat(w.lng, w.lat, stepM, w.headingRad);
          const nextDist = haversineM(userLngLat, [nlng, nlat]);

          if (nextDist < safeMinM) {
            // Clamp outside inner 2 km ring
            const clamped = destinationLngLat(userLngLat[0], userLngLat[1], safeMinM + 40, radialOut);
            w.lng = clamped[0];
            w.lat = clamped[1];
            w.headingRad = radialOut + (Math.random() < 0.5 ? 0.8 : -0.8);
          } else if (nextDist > safeMaxM) {
            // Clamp inside outer 4 km ring
            const clamped = destinationLngLat(userLngLat[0], userLngLat[1], safeMaxM - 40, radialOut);
            w.lng = clamped[0];
            w.lat = clamped[1];
            w.headingRad = radialOut + Math.PI + (Math.random() - 0.5) * 0.9;
          } else {
            w.lng = nlng;
            w.lat = nlat;
          }
          w.ts = nowMs;
        }
      }
    }

    return active;
  }

  return {
    tick,
    getWalkers: () => walkers.slice(),
    reset: () => {
      walkers.length = 0;
      anchorLngLat = null;
      lastTickMs = 0;
    },
  };
}
