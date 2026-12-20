// bibo.run — Persistent Wardrobe, Marketplace Catalog & Hand-Inked Accessory/Pet Art
// Tracks lifetime Steps, Orbs, Duo Meetups & Boops in localStorage so players can claim
// Skins, Headgear, Clothes, Shoes, and Following Pets that appear live on Bibo in AR!

const STORAGE_KEY = 'bibo_wardrobe_profile_v1';

export const CATEGORIES = [
  { id: 'all', label: 'ALL' },
  { id: 'skin', label: 'WHOLE BIBOS' },
  { id: 'pet', label: 'PETS' },
  { id: 'headgear', label: 'HATS' },
];

export const CATALOG = [
  // ===================== WHOLE BIBOS (4-frame / 8-frame Animated Skins) =====================
  {
    id: 'skin-blaze',
    slot: 'skin',
    name: 'Trail Blaze',
    desc: 'Classic sunlit vermilion Bibo with full walk, wave & cheer frames.',
    reqType: 'free',
    reqAmount: 0,
    tint: '#ffffff',
    bodyHex: '#ff4d1a',
    accentHex: '#f4b400',
  },
  {
    id: 'skin-courier',
    slot: 'skin',
    name: 'Trail Courier',
    desc: 'Winged postman cap, heart-sealed trail satchel & 8-frame walk/wave/cheer! Share bibo.run to unlock.',
    reqType: 'shares',
    reqAmount: 1,
    tint: '#ffffff',
    bodyHex: '#ff4d1a',
    accentHex: '#2155cd',
  },
  {
    id: 'skin-matcha',
    slot: 'skin',
    name: 'Matcha Samurai',
    desc: 'Bamboo-leaf hood, glowing sprout pack & animated walk/wave/cheer!',
    reqType: 'steps',
    reqAmount: 50,
    tint: '#ffffff',
    bodyHex: '#2e8b57',
    accentHex: '#cde8b5',
  },
  {
    id: 'skin-gold',
    slot: 'skin',
    name: 'Sunburst Champion',
    desc: 'Golden royal cape, mini crown & animated walk/wave/cheer!',
    reqType: 'orbs',
    reqAmount: 5,
    tint: '#ffffff',
    bodyHex: '#f4b400',
    accentHex: '#fff3b0',
  },
  {
    id: 'skin-sakura',
    slot: 'skin',
    name: 'Sakura Spirit',
    desc: 'Blossom flower, glowing paper lantern & animated walk/wave/cheer!',
    reqType: 'steps',
    reqAmount: 180,
    tint: '#ffffff',
    bodyHex: '#ff7aa2',
    accentHex: '#ffd6e5',
  },
  {
    id: 'skin-manga',
    slot: 'skin',
    name: 'Phantom Detective',
    desc: 'Japanese manga halftone ink, vermilion scarf & animated frames!',
    reqType: 'orbs',
    reqAmount: 15,
    tint: '#ffffff',
    bodyHex: '#242924',
    accentHex: '#ff4d1a',
  },
  {
    id: 'skin-sunburst-explorer',
    slot: 'skin',
    name: 'Sunburst Nomad',
    desc: 'SOL Edition: mint-jade explorer poncho, brass goggles & 8-frame animated walk/wave/cheer!',
    reqType: 'sol',
    reqAmount: 0.15,
    solPrice: 0.15,
    tint: '#ffffff',
    bodyHex: '#14f195',
    accentHex: '#9945ff',
  },
  {
    id: 'skin-celestial-astro',
    slot: 'skin',
    name: 'Starlight Cosmonaut',
    desc: 'SOL Edition: retro ivory spacesuit, bubble helmet, solar-wing jetpack & 8-frame animations!',
    reqType: 'sol',
    reqAmount: 0.25,
    solPrice: 0.25,
    tint: '#ffffff',
    bodyHex: '#8e5bff',
    accentHex: '#2ad99a',
  },
  {
    id: 'skin-prism-samurai',
    slot: 'skin',
    name: 'Prism Shogun',
    desc: 'SOL Edition: crescent kabuto armor, jade-violet lacquer plates & 8-frame animated moves!',
    reqType: 'sol',
    reqAmount: 0.35,
    solPrice: 0.35,
    tint: '#ffffff',
    bodyHex: '#9945ff',
    accentHex: '#f4b400',
  },

  // ===================== HATS (Animated Top-of-Head Accessories) =====================
  {
    id: 'hat-none',
    slot: 'headgear',
    name: 'No Extra Hat',
    desc: 'Show off your Bibo skin’s built-in headgear.',
    reqType: 'free',
    reqAmount: 0,
  },
  {
    id: 'hat-beanie',
    slot: 'headgear',
    name: 'Propeller Beanie',
    desc: 'Wiggles & spins faster every time Bibo jogs or hops!',
    reqType: 'boops',
    reqAmount: 5,
  },
  {
    id: 'hat-kasa',
    slot: 'headgear',
    name: 'Ronin Straw Hat',
    desc: 'Woven Japanese traveler kasa hat that sways with your stride.',
    reqType: 'steps',
    reqAmount: 100,
  },
  {
    id: 'hat-crown',
    slot: 'headgear',
    name: 'Summit Crown',
    desc: 'Solid sun-gold crown with a glowing vermilion gem.',
    reqType: 'orbs',
    reqAmount: 8,
  },
  {
    id: 'hat-kitsune',
    slot: 'headgear',
    name: 'Shrine Fox Mask',
    desc: 'Mystical red-and-cream kitsune festival mask worn jauntily on top.',
    reqType: 'duos',
    reqAmount: 1,
    altReqType: 'quests',
    altReqAmount: 3,
  },

  // ===================== FOLLOWING PETS =====================
  {
    id: 'pet-none',
    slot: 'pet',
    name: 'No Pet',
    desc: 'Walk solo with just Bibo.',
    reqType: 'free',
    reqAmount: 0,
  },
  {
    id: 'pet-duck',
    slot: 'pet',
    name: 'Pebble Duck',
    desc: 'Chubby yellow duckling that waddles & hops behind Bibo!',
    reqType: 'steps',
    reqAmount: 25,
  },
  {
    id: 'pet-shiba',
    slot: 'pet',
    name: 'Mochi Shiba',
    desc: 'Plump smiling Shiba pup with a bright vermilion trail bandana.',
    reqType: 'orbs',
    reqAmount: 4,
  },
  {
    id: 'pet-kitsune',
    slot: 'pet',
    name: 'Mini Kitsune',
    desc: 'Tiny twin-tailed spirit fox with a floating golden diamond.',
    reqType: 'steps',
    reqAmount: 260,
  },
  {
    id: 'pet-wisp',
    slot: 'pet',
    name: 'Orb Buddy',
    desc: 'Bouncy smiling golden diamond sprite hovering beside Bibo.',
    reqType: 'orbs',
    reqAmount: 12,
  },
  {
    id: 'pet-tanuki',
    slot: 'pet',
    name: 'Leaf Tanuki',
    desc: 'Playful raccoon-dog balancing a lucky green leaf on its head.',
    reqType: 'duos',
    reqAmount: 1,
    altReqType: 'quests',
    altReqAmount: 2,
  },
];

const DEFAULT_PROFILE = {
  stats: {
    steps: 0,
    orbs: 0,
    duos: 0,
    boops: 0,
    quests: 0,
    shares: 0,
    snaps: 0,
    runs: 0,
    activeSeconds: 0,
    bestRunSeconds: 0,
    bestRunSteps: 0,
  },
  daily: {
    date: '',
    steps: 0,
    orbs: 0,
    quests: 0,
    boops: 0,
    activeSeconds: 0,
    runs: 0,
    stamps: [],
  },
  streak: {
    current: 0,
    best: 0,
    lastActiveDate: '',
  },
  history: [],
  claimed: ['skin-blaze', 'hat-none', 'pet-none'],
  equipped: {
    skin: 'skin-blaze',
    headgear: 'hat-none',
    pet: 'pet-none',
  },
};

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function yesterdayKey() {
  return new Date(Date.now() - 86400000).toISOString().slice(0, 10);
}

function touchActivityStreak(profile) {
  const today = todayKey();
  if (!profile.streak) {
    profile.streak = { current: 0, best: 0, lastActiveDate: '' };
  }
  if (profile.streak.lastActiveDate === today) return;
  if (profile.streak.lastActiveDate === yesterdayKey()) {
    profile.streak.current = (profile.streak.current || 0) + 1;
  } else {
    profile.streak.current = 1;
  }
  profile.streak.best = Math.max(profile.streak.best || 0, profile.streak.current);
  profile.streak.lastActiveDate = today;
}

export const DAILY_PASSPORT_TASKS = [
  { id: 'daily-steps', title: 'Warm-Up Walk', desc: 'Take 50 steps today', stat: 'steps', target: 50, bonusOrbs: 2 },
  { id: 'daily-orbs', title: 'Orb Collector', desc: 'Collect 6 trail orbs today', stat: 'orbs', target: 6, bonusOrbs: 2 },
  { id: 'daily-quest', title: 'Trail Finisher', desc: 'Clear 1 quest (or 5 boops) today', stat: 'quests', target: 1, altStat: 'boops', altTarget: 5, bonusOrbs: 3 },
];

export function loadProfile() {
  const today = todayKey();
  const makeFresh = () => {
    const fresh = structuredClone(DEFAULT_PROFILE);
    fresh.daily.date = today;
    return fresh;
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return makeFresh();
    const parsed = JSON.parse(raw);
    const claimedSet = new Set([...DEFAULT_PROFILE.claimed, ...(parsed.claimed || [])]);
    const rawDaily = parsed.daily && parsed.daily.date === today ? parsed.daily : null;
    return {
      stats: {
        steps: Math.max(0, Number(parsed.stats?.steps) || 0),
        orbs: Math.max(0, Number(parsed.stats?.orbs) || 0),
        duos: Math.max(0, Number(parsed.stats?.duos) || 0),
        boops: Math.max(0, Number(parsed.stats?.boops) || 0),
        quests: Math.max(0, Number(parsed.stats?.quests) || 0),
        shares: Math.max(0, Number(parsed.stats?.shares) || 0),
        snaps: Math.max(0, Number(parsed.stats?.snaps) || 0),
        runs: Math.max(0, Number(parsed.stats?.runs) || 0),
        activeSeconds: Math.max(0, Number(parsed.stats?.activeSeconds) || 0),
        bestRunSeconds: Math.max(0, Number(parsed.stats?.bestRunSeconds) || 0),
        bestRunSteps: Math.max(0, Number(parsed.stats?.bestRunSteps) || 0),
      },
      daily: rawDaily
        ? {
            date: today,
            steps: Math.max(0, Number(rawDaily.steps) || 0),
            orbs: Math.max(0, Number(rawDaily.orbs) || 0),
            quests: Math.max(0, Number(rawDaily.quests) || 0),
            boops: Math.max(0, Number(rawDaily.boops) || 0),
            activeSeconds: Math.max(0, Number(rawDaily.activeSeconds) || 0),
            runs: Math.max(0, Number(rawDaily.runs) || 0),
            stamps: Array.isArray(rawDaily.stamps) ? rawDaily.stamps : [],
          }
        : { date: today, steps: 0, orbs: 0, quests: 0, boops: 0, activeSeconds: 0, runs: 0, stamps: [] },
      streak: {
        current: Math.max(0, Number(parsed.streak?.current) || 0),
        best: Math.max(0, Number(parsed.streak?.best) || 0),
        lastActiveDate: typeof parsed.streak?.lastActiveDate === 'string' ? parsed.streak.lastActiveDate : '',
      },
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, 12) : [],
      claimed: Array.from(claimedSet),
      equipped: {
        ...DEFAULT_PROFILE.equipped,
        ...(parsed.equipped || {}),
      },
    };
  } catch {
    return makeFresh();
  }
}

export function saveProfile(profile) {
  try {
    const serialized = JSON.stringify(profile);
    localStorage.setItem(STORAGE_KEY, serialized);
    // Verify write actually persisted (guards against broken/private-mode storage)
    return localStorage.getItem(STORAGE_KEY) === serialized;
  } catch {
    return false;
  }
}

export function addProgress({
  steps = 0,
  orbs = 0,
  duos = 0,
  boops = 0,
  quests = 0,
  shares = 0,
  snaps = 0,
  runs = 0,
  activeSeconds = 0,
  countOrbsTowardDaily = true,
} = {}) {
  const p = loadProfile();
  p.daily.date = todayKey();
  let changed = false;
  let activeActivity = false;
  if (steps > 0) { p.stats.steps += steps; p.daily.steps += steps; changed = true; activeActivity = true; }
  if (orbs > 0) {
    p.stats.orbs += orbs;
    // Only real trail orbs count toward the Daily "Orb Collector" stamp (never bonus reward orbs!)
    if (countOrbsTowardDaily) { p.daily.orbs += orbs; activeActivity = true; }
    changed = true;
  }
  if (duos > 0) { p.stats.duos += duos; changed = true; activeActivity = true; }
  if (boops > 0) { p.stats.boops += boops; p.daily.boops += boops; changed = true; }
  if (quests > 0) { p.stats.quests += quests; p.daily.quests += quests; changed = true; activeActivity = true; }
  if (shares > 0) { p.stats.shares += shares; changed = true; }
  if (snaps > 0) { p.stats.snaps += snaps; changed = true; }
  if (runs > 0) { p.stats.runs += runs; p.daily.runs += runs; changed = true; activeActivity = true; }
  if (activeSeconds > 0) {
    const sec = Math.round(activeSeconds);
    if (sec > 0) {
      p.stats.activeSeconds += sec;
      p.daily.activeSeconds += sec;
      changed = true;
      if (p.daily.activeSeconds >= 15) activeActivity = true;
    }
  }
  if (activeActivity) touchActivityStreak(p);
  if (changed) saveProfile(p);
  return p;
}

/**
 * Upsert the active run session into the player's recent run history (latest 10 runs)
 * and update best single-run records.
 */
export function upsertRunHistory({
  id,
  startedAt,
  durationSec = 0,
  steps = 0,
  orbs = 0,
  quests = 0,
  chapter = 'Trail Run',
} = {}) {
  if (!id) return loadProfile();
  const p = loadProfile();
  const entry = {
    id,
    date: todayKey(),
    startedAt: startedAt || Date.now(),
    durationSec: Math.max(0, Math.round(durationSec)),
    steps: Math.max(0, Math.round(steps)),
    orbs: Math.max(0, Math.round(orbs)),
    quests: Math.max(0, Math.round(quests)),
    chapter: String(chapter || 'Trail Run').slice(0, 40),
  };

  p.stats.bestRunSeconds = Math.max(p.stats.bestRunSeconds || 0, entry.durationSec);
  p.stats.bestRunSteps = Math.max(p.stats.bestRunSteps || 0, entry.steps);

  const list = Array.isArray(p.history) ? [...p.history] : [];
  const idx = list.findIndex((r) => r && r.id === id);
  if (idx >= 0) {
    list[idx] = entry;
  } else {
    list.unshift(entry);
  }
  p.history = list.slice(0, 10);
  saveProfile(p);
  return p;
}

/**
 * Evaluate today's 3-stamp Solo Explorer Passport and award bonus Orbs for newly earned stamps!
 * Bonus Orbs credit lifetime spendable orbs ONLY (never daily.orbs) so one stamp never chains into another!
 */
export function evaluateDailyPassport() {
  const p = loadProfile();
  p.daily.date = todayKey();
  const newlyEarned = [];
  let bonusOrbs = 0;

  for (const task of DAILY_PASSPORT_TASKS) {
    if (p.daily.stamps.includes(task.id)) continue;
    const primaryMet = (p.daily[task.stat] || 0) >= task.target;
    const altMet = task.altStat ? (p.daily[task.altStat] || 0) >= task.altTarget : false;
    if (primaryMet || altMet) {
      p.daily.stamps.push(task.id);
      bonusOrbs += task.bonusOrbs;
      newlyEarned.push(task);
    }
  }

  if (newlyEarned.length > 0) {
    p.stats.orbs += bonusOrbs;
    saveProfile(p);
  }

  return {
    profile: p,
    newlyEarned,
    bonusOrbs,
    stampsCount: p.daily.stamps.length,
    totalStamps: DAILY_PASSPORT_TASKS.length,
    allComplete: p.daily.stamps.length >= DAILY_PASSPORT_TASKS.length,
  };
}

export function getItemById(id) {
  return CATALOG.find((item) => item.id === id) || null;
}

export function getProgressForItem(profile, item) {
  if (!item || item.reqType === 'free') {
    return { current: 1, target: 1, met: true, pct: 100, label: 'FREE' };
  }
  if (item.reqType === 'sol') {
    const owned = profile.claimed.includes(item.id);
    return {
      current: owned ? 1 : 0,
      target: 1,
      met: owned,
      pct: owned ? 100 : 0,
      label: `${item.solPrice ?? item.reqAmount} SOL`,
    };
  }
  const unitMap = {
    steps: 'STEPS',
    orbs: 'ORBS',
    duos: item.reqAmount === 1 ? 'DUO' : 'DUOS',
    boops: 'BOOPS',
    quests: item.reqAmount === 1 ? 'QUEST' : 'QUESTS',
    shares: item.reqAmount === 1 ? 'SHARE' : 'SHARES',
  };
  const current = profile.stats[item.reqType] || 0;
  const target = item.reqAmount;
  const primaryPct = Math.min(100, Math.round((current / target) * 100));

  // Optional solo alternative path (e.g. 1 DUO or 2 SOLO QUESTS) so solo players can earn everything!
  if (item.altReqType && item.altReqAmount) {
    const altCur = profile.stats[item.altReqType] || 0;
    const altTarget = item.altReqAmount;
    const altPct = Math.min(100, Math.round((altCur / altTarget) * 100));
    const met = current >= target || altCur >= altTarget;
    const useAlt = altPct > primaryPct;
    const altUnit = altTarget === 1 ? 'QUEST' : 'QUESTS';
    return {
      current: useAlt ? altCur : current,
      target: useAlt ? altTarget : target,
      met,
      pct: Math.max(primaryPct, altPct),
      label: `${target} ${unitMap[item.reqType]} OR ${altTarget} ${altUnit}`,
    };
  }

  return {
    current,
    target,
    met: current >= target,
    pct: primaryPct,
    label: `${target.toLocaleString()} ${unitMap[item.reqType] || ''}`,
  };
}

export function claimItem(itemId) {
  const profile = loadProfile();
  const item = getItemById(itemId);
  if (!item) return { ok: false, saved: false, error: 'not-found', profile };
  if (profile.claimed.includes(itemId)) {
    return { ok: true, already: true, saved: true, profile };
  }
  const prog = getProgressForItem(profile, item);
  if (!prog.met) return { ok: false, saved: false, error: 'locked', profile };
  profile.claimed.push(itemId);
  // Auto-equip newly claimed item for instant delight!
  profile.equipped[item.slot] = itemId;
  const saved = saveProfile(profile);
  if (!saved) {
    return { ok: false, saved: false, error: 'storage', profile: loadProfile() };
  }
  return { ok: true, saved: true, profile };
}

export function grantVerifiedSolItem(itemId, txSignature) {
  const profile = loadProfile();
  const item = getItemById(itemId);
  if (!item || item.reqType !== 'sol') {
    return { ok: false, saved: false, error: 'not-sol-item', profile };
  }
  if (!profile.claimed.includes(itemId)) {
    profile.claimed.push(itemId);
  }
  if (!profile.solReceipts || typeof profile.solReceipts !== 'object') {
    profile.solReceipts = {};
  }
  if (txSignature) {
    profile.solReceipts[itemId] = String(txSignature).trim();
  }
  profile.equipped[item.slot] = itemId;
  const saved = saveProfile(profile);
  if (!saved) {
    return { ok: false, saved: false, error: 'storage', profile: loadProfile() };
  }
  return { ok: true, saved: true, profile };
}

export function equipItem(itemId) {
  const profile = loadProfile();
  const item = getItemById(itemId);
  if (!item || !profile.claimed.includes(itemId)) {
    return { ok: false, saved: false, error: 'not-owned', profile };
  }
  profile.equipped[item.slot] = itemId;
  const saved = saveProfile(profile);
  if (!saved) {
    return { ok: false, saved: false, error: 'storage', profile: loadProfile() };
  }
  return { ok: true, saved: true, profile };
}

export function countClaimable(profile) {
  return CATALOG.filter(
    (item) => !profile.claimed.includes(item.id) && getProgressForItem(profile, item).met
  ).length;
}

// ============================================================================
// Nano Banana Marketplace Sprite Sheet Loader (Flood-Fill Chroma-Key Cutout)
// ============================================================================
const MARKET_SHEETS = {
  pets: './assets/market/pets-sheet.jpg?v=32',
  headgear: './assets/market/headgear-sheet.jpg?v=32',
};

// Dedicated 4-frame (cols:2, rows:2) OR 8-frame (cols:4, rows:2) animated sprite sheets per Whole Bibo / Pet!
// 4-frame layout: [walkA, walkB] / [idle, cheer]
// 8-frame layout: [walk1, walk2, walk3, walk4] / [idle1, idle2, cheer1, cheer2]
const ANIMATED_SHEETS = {
  'skin-blaze': { url: './assets/art/bibo-sprites.jpg?v=25', key: 'green', cols: 2, rows: 2 },
  'skin-courier': { url: './assets/market/skin-courier-sprites.jpg?v=49', key: 'magenta', cols: 4, rows: 2 },
  'skin-matcha': { url: './assets/market/skin-matcha-sprites.jpg?v=33', key: 'magenta', cols: 2, rows: 2 },
  'skin-gold': { url: './assets/market/skin-gold-sprites.jpg?v=33', key: 'magenta', cols: 2, rows: 2 },
  'skin-sakura': { url: './assets/market/skin-sakura-sprites.jpg?v=33', key: 'magenta', cols: 2, rows: 2 },
  'skin-manga': { url: './assets/market/skin-manga-sprites.jpg?v=33', key: 'magenta', cols: 2, rows: 2 },
  'skin-sunburst-explorer': { url: './assets/market/skin-sunburst-explorer-sprites.jpg?v=50', key: 'magenta', cols: 4, rows: 2 },
  'skin-celestial-astro': { url: './assets/market/skin-celestial-astro-sprites.jpg?v=50', key: 'magenta', cols: 4, rows: 2 },
  'skin-prism-samurai': { url: './assets/market/skin-prism-samurai-sprites.jpg?v=50', key: 'magenta', cols: 4, rows: 2 },
};

const ITEM_SHEET_MAP = {
  'pet-duck': { sheet: 'pets', col: 0, row: 0, key: 'magenta' },
  'pet-shiba': { sheet: 'pets', col: 1, row: 0, key: 'magenta' },
  'pet-kitsune': { sheet: 'pets', col: 0, row: 1, key: 'magenta' },
  'pet-tanuki': { sheet: 'pets', col: 1, row: 1, key: 'magenta' },

  'hat-beanie': { sheet: 'headgear', col: 0, row: 0, key: 'magenta' },
  'hat-kasa': { sheet: 'headgear', col: 1, row: 0, key: 'magenta' },
  'hat-crown': { sheet: 'headgear', col: 0, row: 1, key: 'magenta' },
  'hat-kitsune': { sheet: 'headgear', col: 1, row: 1, key: 'magenta' },
};

const _spriteCanvases = new Map();
const _animatedSets = new Map();
let _marketArtPromise = null;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function isBgPixel(r, g, b, mode) {
  if (mode === 'green') {
    return g > 145 && g - r > 42 && g - b > 42;
  }
  // Neon #FF00FF magenta (high R & B, low G — leaves pastel sakura pink untouched!)
  return r > 155 && b > 155 && g < 120 && r - g > 65 && b - g > 65;
}

function cutAndKeyCell(img, col, row, keyMode, cols = 2, rows = 2) {
  const cellW = Math.floor(img.naturalWidth / cols);
  const cellH = Math.floor(img.naturalHeight / rows);
  const padX = Math.floor(cellW * 0.02);
  const padY = Math.floor(cellH * 0.02);
  const sx = col * cellW + padX;
  const sy = row * cellH + padY;
  const sw = cellW - padX * 2;
  const sh = cellH - padY * 2;

  const outSize = 384;
  const work = document.createElement('canvas');
  work.width = outSize;
  work.height = outSize;
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outSize, outSize);

  const imgData = ctx.getImageData(0, 0, outSize, outSize);
  const d = imgData.data;
  const total = outSize * outSize;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const tryPush = (idx) => {
    if (visited[idx]) return;
    const p = idx * 4;
    if (isBgPixel(d[p], d[p + 1], d[p + 2], keyMode)) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  // Seed flood-fill from all 4 edges so interior colors (like Sakura Pink!) are never keyed out
  for (let x = 0; x < outSize; x++) {
    tryPush(x);
    tryPush((outSize - 1) * outSize + x);
  }
  for (let y = 0; y < outSize; y++) {
    tryPush(y * outSize);
    tryPush(y * outSize + (outSize - 1));
  }

  while (head < tail) {
    const idx = queue[head++];
    const p = idx * 4;
    d[p + 3] = 0;

    const x = idx % outSize;
    const y = (idx - x) / outSize;
    if (x > 0) tryPush(idx - 1);
    if (x < outSize - 1) tryPush(idx + 1);
    if (y > 0) tryPush(idx - outSize);
    if (y < outSize - 1) tryPush(idx + outSize);
  }

  // Softly de-fringe 1px anti-aliased edge pixels touching transparent background
  for (let y = 1; y < outSize - 1; y++) {
    for (let x = 1; x < outSize - 1; x++) {
      const idx = y * outSize + x;
      if (visited[idx]) continue;
      if (
        visited[idx - 1] ||
        visited[idx + 1] ||
        visited[idx - outSize] ||
        visited[idx + outSize]
      ) {
        const p = idx * 4;
        const r = d[p];
        const g = d[p + 1];
        const b = d[p + 2];
        if (keyMode === 'magenta' && r - g > 30 && b - g > 30) {
          d[p + 3] = 0;
        } else if (keyMode === 'green' && g - r > 22 && g - b > 22) {
          d[p + 3] = 0;
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);

  // Tightly crop bounding box & re-center neatly so every sprite fills its card & AR plane!
  let minX = outSize;
  let minY = outSize;
  let maxX = 0;
  let maxY = 0;
  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      if (d[(y * outSize + x) * 4 + 3] > 20) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX <= minX || maxY <= minY) return work;

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const trimmed = document.createElement('canvas');
  trimmed.width = 320;
  trimmed.height = 320;
  const tctx = trimmed.getContext('2d');
  const margin = 16;
  const avail = 320 - margin * 2;
  const scale = Math.min(avail / bw, avail / bh);
  const dw = bw * scale;
  const dh = bh * scale;
  tctx.drawImage(work, minX, minY, bw, bh, (320 - dw) / 2, (320 - dh) / 2, dw, dh);
  return trimmed;
}

export function getNanoBananaSprite(itemId) {
  return _spriteCanvases.get(itemId) || null;
}

export function getAnimatedSpriteSet(itemId) {
  return _animatedSets.get(itemId) || null;
}

export function loadMarketArtwork() {
  if (_marketArtPromise) return _marketArtPromise;
  _marketArtPromise = (async () => {
    const loadedSheets = {};
    await Promise.all([
      ...Object.entries(MARKET_SHEETS).map(async ([name, url]) => {
        try {
          loadedSheets[name] = await loadImage(url);
        } catch (err) {
          console.warn(`[Wardrobe] Could not load ${name} sheet:`, err);
        }
      }),
      ...Object.entries(ANIMATED_SHEETS).map(async ([itemId, cfg]) => {
        try {
          const img = await loadImage(cfg.url);
          const cols = cfg.cols || 2;
          const rows = cfg.rows || 2;
          let frames;
          if (cols === 4 && rows === 2) {
            // Full 8-frame animation sheet!
            // Row 0: 4-frame walk cycle; Row 1: 2-frame idle/wave + 2-frame cheer/jump!
            const walk = [
              cutAndKeyCell(img, 0, 0, cfg.key, 4, 2),
              cutAndKeyCell(img, 1, 0, cfg.key, 4, 2),
              cutAndKeyCell(img, 2, 0, cfg.key, 4, 2),
              cutAndKeyCell(img, 3, 0, cfg.key, 4, 2),
            ];
            const idle = [
              cutAndKeyCell(img, 0, 1, cfg.key, 4, 2),
              cutAndKeyCell(img, 1, 1, cfg.key, 4, 2),
            ];
            const cheer = [
              cutAndKeyCell(img, 2, 1, cfg.key, 4, 2),
              cutAndKeyCell(img, 3, 1, cfg.key, 4, 2),
            ];
            frames = {
              walk,
              idle,
              cheer,
              walkA: walk[0],
              walkB: walk[2],
              wait: idle[0],
            };
          } else {
            const walkA = cutAndKeyCell(img, 0, 0, cfg.key, 2, 2);
            const walkB = cutAndKeyCell(img, 1, 0, cfg.key, 2, 2);
            const wait = cutAndKeyCell(img, 0, 1, cfg.key, 2, 2);
            const cheerF = cutAndKeyCell(img, 1, 1, cfg.key, 2, 2);
            frames = {
              walk: [walkA, walkB],
              idle: [wait],
              cheer: [cheerF],
              walkA,
              walkB,
              wait,
            };
          }
          _animatedSets.set(itemId, frames);
          // Use the front-facing smiling/waving frame as the Marketplace card portrait!
          _spriteCanvases.set(itemId, frames.wait);
        } catch (err) {
          console.warn(`[Wardrobe] Could not load animated sheet for ${itemId}:`, err);
        }
      }),
    ]);

    Object.entries(ITEM_SHEET_MAP).forEach(([itemId, info]) => {
      const img = loadedSheets[info.sheet];
      if (!img) return;
      _spriteCanvases.set(itemId, cutAndKeyCell(img, info.col, info.row, info.key, 2, 2));
    });
    return _spriteCanvases;
  })();
  return _marketArtPromise;
}

// ============================================================================
// Hand-Inked Canvas2D Artwork Generator (instant fallback + Nano Banana overlay)
// ============================================================================
const INK = '#141914';
const PAPER = '#f4eee2';
const BLAZE = '#ff4d1a';
const GOLD = '#f4b400';
const COBALT = '#2155cd';
const PINE = '#1f6e43';

export function drawAccessoryArtwork(ctx, itemId, size = 256) {
  ctx.clearRect(0, 0, size, size);
  const nb = getNanoBananaSprite(itemId);
  if (nb) {
    ctx.drawImage(nb, 0, 0, size, size);
    return;
  }
  const s = size / 256;
  ctx.save();
  ctx.scale(s, s);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  switch (itemId) {
    // ---- SKINS (Swatch medallion) ----
    case 'skin-blaze':
    case 'skin-matcha':
    case 'skin-gold':
    case 'skin-sakura':
    case 'skin-manga': {
      const it = getItemById(itemId);
      // Cute mini Bibo head swatch
      ctx.fillStyle = it.bodyHex;
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.beginPath(); ctx.arc(76, 86, 26, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(180, 86, 26, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(128, 140, 74, 66, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Cream muzzle
      ctx.fillStyle = PAPER;
      ctx.beginPath(); ctx.ellipse(128, 152, 46, 36, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(98, 130, 9, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(158, 130, 9, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(128, 144, 9, 6, 0, 0, Math.PI * 2); ctx.fill();
      ctx.lineWidth = 6;
      ctx.beginPath(); ctx.moveTo(114, 158); ctx.quadraticCurveTo(128, 170, 142, 158); ctx.stroke();
      break;
    }

    // ---- HEADGEAR ----
    case 'hat-none': {
      ctx.fillStyle = BLAZE;
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.beginPath(); ctx.arc(128, 146, 66, Math.PI, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.roundRect(50, 142, 156, 22, 11); ctx.fill();
      break;
    }
    case 'hat-beanie': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      // Dome with colorful panels
      ctx.fillStyle = COBALT;
      ctx.beginPath(); ctx.arc(128, 160, 70, Math.PI, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.moveTo(128, 90); ctx.quadraticCurveTo(100, 125, 102, 160); ctx.lineTo(154, 160); ctx.quadraticCurveTo(156, 125, 128, 90); ctx.fill(); ctx.stroke();
      // Rim
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.roundRect(54, 150, 148, 26, 12); ctx.fill(); ctx.stroke();
      // Propeller stem & blades
      ctx.fillStyle = PAPER;
      ctx.fillRect(121, 66, 14, 26); ctx.strokeRect(121, 66, 14, 26);
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.ellipse(86, 66, 36, 11, -0.15, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.ellipse(170, 66, 36, 11, 0.15, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(128, 66, 10, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'hat-kasa': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = '#e6bd6b';
      ctx.beginPath();
      ctx.moveTo(128, 64);
      ctx.lineTo(234, 166);
      ctx.quadraticCurveTo(128, 192, 22, 166);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Red ribbon tie
      ctx.fillStyle = BLAZE;
      ctx.beginPath();
      ctx.ellipse(128, 108, 38, 11, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Woven ribs
      ctx.lineWidth = 5;
      for (const tx of [62, 95, 161, 194]) {
        ctx.beginPath(); ctx.moveTo(128, 72); ctx.lineTo(tx, 166); ctx.stroke();
      }
      break;
    }
    case 'hat-crown': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = GOLD;
      ctx.beginPath();
      ctx.moveTo(46, 178);
      ctx.lineTo(36, 86);
      ctx.lineTo(90, 128);
      ctx.lineTo(128, 62);
      ctx.lineTo(166, 128);
      ctx.lineTo(220, 86);
      ctx.lineTo(210, 178);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Center vermilion gem
      ctx.fillStyle = BLAZE;
      ctx.beginPath();
      ctx.moveTo(128, 122); ctx.lineTo(148, 146); ctx.lineTo(128, 170); ctx.lineTo(108, 146);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      break;
    }
    case 'hat-kitsune': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = PAPER;
      ctx.beginPath();
      ctx.moveTo(64, 58); ctx.lineTo(106, 100); ctx.lineTo(150, 100); ctx.lineTo(192, 58);
      ctx.lineTo(204, 142); ctx.quadraticCurveTo(128, 214, 52, 142); ctx.closePath();
      ctx.fill(); ctx.stroke();
      // Red ear tips & markings
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.moveTo(68, 66); ctx.lineTo(94, 96); ctx.lineTo(66, 106); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.moveTo(188, 66); ctx.lineTo(162, 96); ctx.lineTo(190, 106); ctx.closePath(); ctx.fill();
      // Slanted fox eyes
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.ellipse(98, 140, 18, 8, 0.28, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(158, 140, 18, 8, -0.28, 0, Math.PI * 2); ctx.fill();
      // Forehead diamond
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.moveTo(128, 108); ctx.lineTo(140, 122); ctx.lineTo(128, 136); ctx.lineTo(116, 122); ctx.closePath(); ctx.fill();
      break;
    }

    // ---- CLOTHES ----
    case 'clothes-none': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.roundRect(52, 106, 152, 40, 18); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.roundRect(142, 136, 38, 66, 12); ctx.fill(); ctx.stroke();
      break;
    }
    case 'clothes-hoodie': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = PINE;
      ctx.beginPath();
      ctx.moveTo(72, 74); ctx.lineTo(184, 74); ctx.lineTo(214, 168); ctx.lineTo(176, 174);
      ctx.lineTo(172, 198); ctx.lineTo(84, 198); ctx.lineTo(80, 174); ctx.lineTo(42, 168);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.arc(128, 82, 26, 0, Math.PI); ctx.fill(); ctx.stroke();
      ctx.lineWidth = 7;
      ctx.beginPath(); ctx.moveTo(128, 108); ctx.lineTo(128, 196); ctx.stroke();
      break;
    }
    case 'clothes-cape': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = BLAZE;
      ctx.beginPath();
      ctx.moveTo(82, 68); ctx.lineTo(174, 68);
      ctx.quadraticCurveTo(214, 146, 224, 204);
      ctx.quadraticCurveTo(128, 182, 32, 204);
      ctx.quadraticCurveTo(42, 146, 82, 68);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      // Gold clasp
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.arc(128, 72, 20, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      break;
    }
    case 'clothes-haori': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = COBALT;
      ctx.beginPath();
      ctx.moveTo(66, 68); ctx.lineTo(190, 68); ctx.lineTo(222, 152); ctx.lineTo(182, 166);
      ctx.lineTo(184, 204); ctx.lineTo(72, 204); ctx.lineTo(74, 166); ctx.lineTo(34, 152);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      // Cream lapels + gold cord
      ctx.fillStyle = PAPER;
      ctx.fillRect(108, 68, 40, 136); ctx.strokeRect(108, 68, 40, 136);
      ctx.strokeStyle = GOLD; ctx.lineWidth = 10;
      ctx.beginPath(); ctx.moveTo(106, 130); ctx.lineTo(150, 130); ctx.stroke();
      break;
    }
    case 'clothes-vest': {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 10;
      ctx.fillStyle = GOLD;
      ctx.beginPath();
      ctx.roundRect(68, 64, 120, 138, 22); ctx.fill(); ctx.stroke();
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.moveTo(128, 96); ctx.lineTo(154, 132); ctx.lineTo(128, 168); ctx.lineTo(102, 132); ctx.closePath(); ctx.fill(); ctx.stroke();
      break;
    }

    // ---- SHOES ----
    case 'shoes-none': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10; ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.roundRect(72, 86, 66, 78, 16); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.roundRect(68, 138, 124, 48, 20); ctx.fill(); ctx.stroke();
      break;
    }
    case 'shoes-sneakers': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10; ctx.fillStyle = COBALT;
      ctx.beginPath(); ctx.roundRect(48, 114, 158, 66, 22); ctx.fill(); ctx.stroke();
      ctx.fillStyle = PAPER;
      ctx.beginPath(); ctx.roundRect(44, 162, 166, 24, 10); ctx.fill(); ctx.stroke();
      // Gold lightning bolt
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.moveTo(132, 116); ctx.lineTo(104, 144); ctx.lineTo(126, 144); ctx.lineTo(112, 168); ctx.lineTo(150, 136); ctx.lineTo(128, 136); ctx.closePath(); ctx.fill(); ctx.stroke();
      break;
    }
    case 'shoes-geta': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10; ctx.fillStyle = '#d49a5a';
      ctx.fillRect(68, 154, 28, 42); ctx.strokeRect(68, 154, 28, 42);
      ctx.fillRect(160, 154, 28, 42); ctx.strokeRect(160, 154, 28, 42);
      ctx.beginPath(); ctx.roundRect(42, 124, 172, 34, 10); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = BLAZE; ctx.lineWidth = 14;
      ctx.beginPath(); ctx.moveTo(80, 128); ctx.quadraticCurveTo(128, 72, 176, 128); ctx.stroke();
      break;
    }
    case 'shoes-rocket': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10;
      // Flame jet
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.moveTo(42, 156); ctx.lineTo(14, 172); ctx.lineTo(44, 186); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.roundRect(74, 78, 66, 86, 16); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.roundRect(68, 132, 126, 52, 20); ctx.fill(); ctx.stroke();
      ctx.fillStyle = BLAZE;
      ctx.fillRect(74, 100, 66, 18); ctx.strokeRect(74, 100, 66, 18);
      break;
    }
    case 'shoes-skates': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10; ctx.fillStyle = '#ff7aa2';
      ctx.beginPath(); ctx.roundRect(68, 72, 72, 82, 16); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.roundRect(62, 120, 128, 46, 18); ctx.fill(); ctx.stroke();
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.arc(88, 186, 20, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(166, 186, 20, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      break;
    }

    // ---- FOLLOWING PETS ----
    case 'pet-none': {
      ctx.strokeStyle = INK; ctx.lineWidth = 8; ctx.setLineDash([12, 12]);
      ctx.beginPath(); ctx.arc(128, 128, 62, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
    case 'pet-duck': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10;
      // Plump yellow duckling!
      ctx.fillStyle = '#ffe047';
      ctx.beginPath(); ctx.ellipse(124, 158, 62, 48, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(138, 102, 44, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Little wing
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.ellipse(104, 162, 26, 16, -0.25, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Orange beak & feet
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.ellipse(184, 108, 22, 12, 0.1, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(104, 208, 18, 9, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(148, 208, 18, 9, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Cute eye & blush
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(150, 96, 8, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#ff857a';
      ctx.beginPath(); ctx.ellipse(134, 112, 10, 6, 0, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'pet-shiba': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10;
      // Plump Shiba Inu body + curled tail
      ctx.fillStyle = '#e89d4c';
      ctx.beginPath(); ctx.arc(72, 134, 24, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(124, 164, 58, 42, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Pointy ears
      ctx.beginPath(); ctx.moveTo(92, 86); ctx.lineTo(84, 46); ctx.lineTo(120, 72); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(156, 72); ctx.lineTo(186, 46); ctx.lineTo(182, 88); ctx.closePath(); ctx.fill(); ctx.stroke();
      // Round Shiba head
      ctx.beginPath(); ctx.ellipse(138, 108, 52, 44, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Cream cheeks
      ctx.fillStyle = PAPER;
      ctx.beginPath(); ctx.ellipse(142, 124, 38, 24, 0, 0, Math.PI * 2); ctx.fill();
      // Red bandana
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.moveTo(100, 146); ctx.lineTo(174, 146); ctx.lineTo(142, 178); ctx.closePath(); ctx.fill(); ctx.stroke();
      // Face
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(120, 104, 7, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(160, 104, 7, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(142, 118, 8, 5, 0, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'pet-kitsune': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10;
      // Twin fluffy spirit tails
      ctx.fillStyle = PAPER;
      ctx.beginPath(); ctx.ellipse(64, 144, 36, 20, -0.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(76, 174, 34, 18, -0.15, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Body & head
      ctx.beginPath(); ctx.ellipse(130, 166, 46, 38, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(96, 86); ctx.lineTo(86, 38); ctx.lineTo(126, 72); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(154, 72); ctx.lineTo(192, 38); ctx.lineTo(182, 88); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(138, 108, 48, 40, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Vermilion accents + gold halo orb
      ctx.fillStyle = BLAZE;
      ctx.beginPath(); ctx.arc(138, 92, 9, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = GOLD;
      ctx.beginPath(); ctx.moveTo(138, 22); ctx.lineTo(150, 38); ctx.lineTo(138, 54); ctx.lineTo(126, 38); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(120, 110, 6.5, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(156, 110, 6.5, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'pet-wisp': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10;
      // Glowing happy golden diamond orb sprite!
      ctx.fillStyle = GOLD;
      ctx.beginPath();
      ctx.moveTo(128, 34); ctx.lineTo(206, 128); ctx.lineTo(128, 222); ctx.lineTo(50, 128);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#ffe885';
      ctx.beginPath();
      ctx.moveTo(128, 62); ctx.lineTo(176, 128); ctx.lineTo(128, 194); ctx.lineTo(80, 128);
      ctx.closePath(); ctx.fill();
      // Cute kawaii eyes & smile
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(106, 122, 8.5, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(150, 122, 8.5, 0, Math.PI * 2); ctx.fill();
      ctx.lineWidth = 6;
      ctx.beginPath(); ctx.moveTo(116, 140); ctx.quadraticCurveTo(128, 152, 140, 140); ctx.stroke();
      ctx.fillStyle = '#ff857a';
      ctx.beginPath(); ctx.ellipse(90, 134, 9, 5, 0, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(166, 134, 9, 5, 0, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'pet-tanuki': {
      ctx.strokeStyle = INK; ctx.lineWidth = 10;
      // Fluffy striped tail
      ctx.fillStyle = '#8b5a2b';
      ctx.beginPath(); ctx.ellipse(66, 166, 38, 22, -0.35, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Round belly
      ctx.beginPath(); ctx.ellipse(132, 166, 54, 42, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#d9b99b';
      ctx.beginPath(); ctx.ellipse(140, 170, 32, 26, 0, 0, Math.PI * 2); ctx.fill();
      // Head & round ears
      ctx.fillStyle = '#8b5a2b';
      ctx.beginPath(); ctx.arc(98, 76, 18, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(174, 76, 18, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(136, 110, 50, 42, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Dark tanuki eye mask
      ctx.fillStyle = '#3d2817';
      ctx.beginPath(); ctx.ellipse(116, 110, 18, 13, 0, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(156, 110, 18, 13, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = PAPER;
      ctx.beginPath(); ctx.arc(116, 109, 5.5, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(156, 109, 5.5, 0, Math.PI * 2); ctx.fill();
      // Lucky green leaf on head!
      ctx.fillStyle = '#2fa85e';
      ctx.beginPath(); ctx.ellipse(144, 62, 26, 13, -0.3, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      break;
    }
  }

  ctx.restore();
}

/**
 * Render a full dressed-up Bibo + following pet preview in the Marketplace fitting room!
 */
export function drawBiboFittingRoom(ctx, equipped, width, height, tick = 0) {
  ctx.clearRect(0, 0, width, height);
  const hasPet = equipped.pet && equipped.pet !== 'pet-none';
  const cx = hasPet ? width * 0.40 : width * 0.50;
  const groundY = height * 0.88;
  const bounce = Math.abs(Math.sin(tick * 3.5)) * 7;

  // Ground shadow under Bibo
  ctx.fillStyle = 'rgba(20, 25, 20, 0.16)';
  ctx.beginPath();
  ctx.ellipse(cx, groundY + 2, 68, 15, 0, 0, Math.PI * 2);
  ctx.fill();

  const skinId = equipped.skin || 'skin-blaze';
  const animSet = getAnimatedSpriteSet(skinId);
  let skinSprite = getNanoBananaSprite(skinId);
  if (animSet) {
    // Showcase ALL animation frames smoothly in the Fitting Room (4-frame or 8-frame!)
    const seq = [...animSet.idle, ...animSet.walk, ...animSet.cheer];
    const phase = Math.floor(tick * (seq.length > 4 ? 2.4 : 1.35)) % seq.length;
    skinSprite = seq[phase];
  }
  if (skinSprite) {
    // Clean, polished Whole Bibo + animated Hat perched on top!
    ctx.save();
    ctx.translate(cx, groundY - bounce);
    const squish = Math.sin(tick * 3.5) * 0.03;
    ctx.scale(1 + squish, 1 - squish);

    // Whole Bibo animated skin sprite
    ctx.drawImage(skinSprite, -106, -218, 212, 218);

    // Optional animated Hat cleanly perched on Bibo's head!
    if (equipped.headgear && equipped.headgear !== 'hat-none') {
      const hatSpr = getNanoBananaSprite(equipped.headgear);
      if (hatSpr) {
        const hatBob = Math.sin(tick * 5.2) * 3;
        const hatTilt = equipped.headgear === 'hat-beanie'
          ? Math.sin(tick * 11) * 0.09
          : Math.sin(tick * 3.5) * 0.06;
        const hy = equipped.headgear === 'hat-kitsune' ? -224 : -248;
        ctx.save();
        ctx.translate(0, hy + 46 + hatBob);
        ctx.rotate(hatTilt);
        ctx.drawImage(hatSpr, -56, -46, 112, 92);
        ctx.restore();
      }
    }

    ctx.restore();
  } else {
    // Instant Canvas2D fallback while Nano Banana sheets finish downloading
    const skin = getItemById(equipped.skin) || CATALOG[0];
    const bodyColor = skin.bodyHex || BLAZE;
    ctx.save();
    ctx.translate(cx, groundY - bounce);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 6;
    ctx.fillStyle = bodyColor;
    ctx.beginPath(); ctx.ellipse(0, -68, 52, 48, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = PAPER;
    ctx.beginPath(); ctx.ellipse(0, -138, 46, 40, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  // Equipped Nano Banana Following Pet bouncing cheerfully right beside Bibo!
  if (hasPet) {
    const px = width * 0.77;
    const petBounce = Math.abs(Math.sin(tick * 4.6 + 0.8)) * 9;
    ctx.fillStyle = 'rgba(20, 25, 20, 0.15)';
    ctx.beginPath();
    ctx.ellipse(px, groundY + 2, 38, 10, 0, 0, Math.PI * 2);
    ctx.fill();

    const petAnim = getAnimatedSpriteSet(equipped.pet);
    let petSpr = getNanoBananaSprite(equipped.pet);
    if (petAnim) {
      const pSeq = [...petAnim.walk, ...petAnim.idle, ...petAnim.cheer];
      petSpr = pSeq[Math.floor(tick * 2.4) % pSeq.length];
    }
    if (petSpr) {
      ctx.save();
      ctx.translate(px, groundY - petBounce);
      ctx.rotate(Math.sin(tick * 4.6) * 0.06);
      ctx.drawImage(petSpr, -58, -112, 116, 116);
      ctx.restore();
    } else {
      const petCanvas = document.createElement('canvas');
      petCanvas.width = 160;
      petCanvas.height = 160;
      drawAccessoryArtwork(petCanvas.getContext('2d'), equipped.pet, 160);
      ctx.drawImage(petCanvas, px - 52, groundY - 102 - petBounce, 104, 104);
    }
  }
}
