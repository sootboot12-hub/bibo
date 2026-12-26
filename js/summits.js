// bibo.run — Verified Summits, Celebration Card, On-Device Postcard PNG,
// Digital Summit Register (Guestbook + Photos), Peak Crown, Summit Passport,
// Conquered Map Flags & Live Realtime Summit Flares.

export function makePeakKey(lng, lat) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return '';
  return `pk:${Math.round(lat * 1000)},${Math.round(lng * 1000)}`;
}

export function getRankForStats(stats) {
  const count = Number(stats?.summitCount || stats?.summit_count || 0);
  const highest = Number(stats?.highestEle || stats?.highest_ele || 0);
  if (count >= 25 || highest >= 2500) return { title: 'APEX', badge: '▲', nextAt: null };
  if (count >= 12 || highest >= 1500) return { title: 'ALPINIST', badge: '⛰', nextAt: 25 };
  if (count >= 6 || highest >= 800) return { title: 'RIDGERUNNER', badge: '◈', nextAt: 12 };
  if (count >= 3) return { title: 'PATHFINDER', badge: '✦', nextAt: 6 };
  if (count >= 1) return { title: 'SCOUT', badge: '⚑', nextAt: 3 };
  return { title: 'TRAILHEAD', badge: '○', nextAt: 1 };
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m} min`;
  return `${s}s`;
}

function formatDateShort(ts) {
  try {
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '';
  }
}

function formatRelativeDate(ts) {
  const diff = Math.max(0, Date.now() - Number(ts || 0));
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 14) return `${days}d ago`;
  return formatDateShort(ts);
}

function computeStreakDays(entries) {
  const days = new Set();
  for (const e of entries) {
    const dayStr = e.summitDay || (Number.isFinite(e.ts) ? new Date(e.ts).toISOString().slice(0, 10) : null);
    if (dayStr) days.add(dayStr);
  }
  if (!days.size) return 0;
  const now = new Date();
  const todayUtc = now.toISOString().slice(0, 10);
  const yestUtc = new Date(now.getTime() - 86400000).toISOString().slice(0, 10);
  let cursor = days.has(todayUtc) ? now : days.has(yestUtc) ? new Date(now.getTime() - 86400000) : null;
  if (!cursor) return 0;
  let streak = 0;
  while (true) {
    const key = cursor.toISOString().slice(0, 10);
    if (!days.has(key)) break;
    streak += 1;
    cursor = new Date(cursor.getTime() - 86400000);
  }
  return streak;
}

function sampleCoordsForCard(coords, maxPts = 48) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  if (coords.length <= maxPts) return coords.map((c) => [Number(c[0].toFixed(5)), Number(c[1].toFixed(5))]);
  const out = [];
  const step = (coords.length - 1) / (maxPts - 1);
  for (let i = 0; i < maxPts; i++) {
    const pt = coords[Math.min(coords.length - 1, Math.round(i * step))];
    out.push([Number(pt[0].toFixed(5)), Number(pt[1].toFixed(5))]);
  }
  return out;
}

function buildFlagIconCanvas() {
  const c = document.createElement('canvas');
  c.width = 40;
  c.height = 44;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  // Shadow
  ctx.fillStyle = 'rgba(20,25,20,0.28)';
  ctx.beginPath();
  ctx.ellipse(20, 40, 10, 3.5, 0, 0, Math.PI * 2);
  ctx.fill();
  // Pole
  ctx.fillStyle = '#141914';
  ctx.fillRect(11, 6, 4, 34);
  // Gold pennant with crisp ink border
  ctx.beginPath();
  ctx.moveTo(14, 7);
  ctx.lineTo(36, 14);
  ctx.lineTo(14, 23);
  ctx.closePath();
  ctx.fillStyle = '#f4b400';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#141914';
  ctx.lineJoin = 'miter';
  ctx.stroke();
  // Tiny pine check stripe inside pennant
  ctx.beginPath();
  ctx.moveTo(18, 15);
  ctx.lineTo(21, 18);
  ctx.lineTo(27, 13);
  ctx.strokeStyle = '#1f6e43';
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'square';
  ctx.stroke();
  return c;
}

async function compressSummitPhoto(file, maxSide = 720) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  return await new Promise((resolve, reject) => {
    c.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode photo'))),
      'image/jpeg',
      0.82
    );
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image_load_failed'));
    img.src = src;
  });
}

export function createSummitController(ctx) {
  const {
    supabaseUrl,
    supabaseKey,
    summitBucket = 'bibo-summits',
    defaultAvatar,
    storageKey,
    flagsPrefKey = 'bibo_show_conquered_flags_v1',
    map,
    getIdentity,
    getAuthToken,
    ensureAuthSession,
    verifyRealDeviceForSpawn,
    callVerifyDevice,
    isDeviceVerified,
    getGpsState,
    getActiveWalk,
    getChannel,
    isFriend,
    getFriends,
    getPeerProfile,
    sendSummitToFriend,
    openAnimatedSurface,
    closeAnimatedSurface,
    popBadge,
    closeOtherOverlays,
    onStartWalkBack,
    onStartNextPeak,
    onWalkToPeak,
    onTriggerFindPeak,
    onPeakCrownLoaded,
    onStatsChanged,
    showToast,
    haversineM,
    formatElevationM,
    formatPeakDistance,
    formatCoords,
    loadJson,
    saveJson,
    genId,
  } = ctx;

  const CONQUERED_SOURCE = 'bibo-conquered-peaks';
  const CONQUERED_LAYER = 'bibo-conquered-peaks-layer';
  const CONQUERED_ICON = 'bibo-conquered-flag';

  // Normalize localStorage summitLog (supports legacy v1 `{ name, ele, ts }` entries!)
  const rawLog = loadJson(storageKey, {});
  const summitMap = {};
  for (const [k, v] of Object.entries(rawLog || {})) {
    if (!v || typeof v !== 'object') continue;
    let lat = Number(v.lat);
    let lng = Number(v.lng);
    let summitDay = v.summitDay || null;
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && k.includes(':')) {
      const parts = k.split(':');
      if (!summitDay && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) summitDay = parts[0];
      const coordPart = parts[1] || '';
      const [latStr, lngStr] = coordPart.split(',');
      lat = Number(latStr);
      lng = Number(lngStr);
    }
    const peakKey = v.peakKey || (Number.isFinite(lng) && Number.isFinite(lat) ? makePeakKey(lng, lat) : '');
    const day = summitDay || (Number.isFinite(v.ts) ? new Date(v.ts).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
    const normKey = peakKey ? `${day}:${peakKey}` : k;
    summitMap[normKey] = {
      key: normKey,
      id: v.id || null,
      peakKey,
      peakName: String(v.peakName || v.name || 'Area Peak').slice(0, 80),
      ele: Math.round(Number(v.ele || 0)),
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      walkDistanceM: Number.isFinite(Number(v.walkDistanceM)) ? Math.round(Number(v.walkDistanceM)) : null,
      walkDurationS: Number.isFinite(Number(v.walkDurationS)) ? Math.round(Number(v.walkDurationS)) : null,
      elevationGainM: Number.isFinite(Number(v.elevationGainM)) ? Math.round(Number(v.elevationGainM)) : null,
      note: typeof v.note === 'string' ? v.note : '',
      photoUrl: typeof v.photoUrl === 'string' ? v.photoUrl : '',
      verified: Boolean(v.verified),
      isFirstAscent: Boolean(v.isFirstAscent),
      isNewKing: Boolean(v.isNewKing),
      summitDay: day,
      ts: Number(v.ts) || Date.now(),
      routeCoords: Array.isArray(v.routeCoords) ? v.routeCoords : null,
    };
  }

  let showConqueredFlags = loadJson(flagsPrefKey, true) !== false;
  let lastSummitCount = -1;
  let activeModalRecord = null;
  let activeModalOrigin = null;
  let modalOpen = false;
  let peakCardOpen = false;
  let activePeakCardTarget = null;
  let passportOpen = false;
  let flareTimer = null;
  let flagLayerWired = false;
  let claimInFlightKey = null;

  const peakRegisterCache = new Map(); // peakKey -> { peak, entries, fetchedAt }
  const peerSummaryCache = new Map(); // playerId -> summary

  const summitBadge = document.getElementById('summit-badge');
  const summitModal = document.getElementById('summit-modal');
  const peakCard = document.getElementById('peak-card');
  const passportPanel = document.getElementById('passport-panel');
  const flareBanner = document.getElementById('flare-banner');
  const photoLightbox = document.getElementById('photo-lightbox');

  function persistSummits() {
    saveJson(storageKey, summitMap);
  }

  function getAllSummitsSorted() {
    return Object.values(summitMap).sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  }

  function getUniqueConqueredPeaks() {
    const byKey = new Map();
    for (const s of getAllSummitsSorted()) {
      if (!s.peakKey || !Number.isFinite(s.lat) || !Number.isFinite(s.lng)) continue;
      if (!byKey.has(s.peakKey)) {
        byKey.set(s.peakKey, { ...s, count: 1 });
      } else {
        byKey.get(s.peakKey).count += 1;
      }
    }
    return Array.from(byKey.values());
  }

  function computeStats() {
    const list = getAllSummitsSorted();
    const uniqueSet = new Set();
    let highestEle = 0;
    let highestPeakName = '';
    let totalEleM = 0;
    for (const s of list) {
      if (s.peakKey) uniqueSet.add(s.peakKey);
      const ele = Math.max(0, Math.round(Number(s.ele || 0)));
      if (ele > highestEle) {
        highestEle = ele;
        highestPeakName = s.peakName || 'Area Peak';
      }
      totalEleM += Math.max(0, Number.isFinite(s.elevationGainM) ? s.elevationGainM : ele);
    }
    const summitCount = list.length;
    const uniquePeaks = uniqueSet.size || summitCount;
    const streakDays = computeStreakDays(list);
    const rank = getRankForStats({ summitCount, highestEle });
    return {
      summitCount,
      uniquePeaks,
      highestEle,
      highestPeakName,
      totalEleM,
      streakDays,
      rank,
    };
  }

  function hasClaimedPeakToday(peakKey) {
    if (!peakKey) return false;
    const today = new Date().toISOString().slice(0, 10);
    return Boolean(summitMap[`${today}:${peakKey}`]);
  }

  function renderSummitBadge() {
    if (!summitBadge) return;
    const { summitCount, rank } = computeStats();
    summitBadge.textContent = `⛰ ${summitCount}`;
    summitBadge.classList.toggle('empty', summitCount <= 0);
    summitBadge.classList.remove('hidden');
    summitBadge.title =
      summitCount <= 0
        ? 'Summit Passport — climb your first peak!'
        : `${summitCount} ${summitCount === 1 ? 'summit' : 'summits'} (${rank.title}) — tap to open Passport`;
    if (lastSummitCount >= 0 && summitCount > lastSummitCount) {
      popBadge(summitBadge);
    }
    lastSummitCount = summitCount;
  }

  // ---------------- Raw PostgREST RPC Helper ----------------

  async function callRpc(name, body, { useUserAuth = false } = {}) {
    try {
      const token = useUserAuth ? getAuthToken?.() || supabaseKey : supabaseKey;
      const res = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  // ---------------- Conquered Peaks Flags Layer on Map ----------------

  function buildConqueredGeoJson() {
    if (!showConqueredFlags) return { type: 'FeatureCollection', features: [] };
    const unique = getUniqueConqueredPeaks();
    return {
      type: 'FeatureCollection',
      features: unique.map((p) => ({
        type: 'Feature',
        properties: {
          peakKey: p.peakKey,
          name: p.peakName,
          ele: p.ele,
          count: p.count,
          isFirstAscent: Boolean(p.isFirstAscent),
        },
        geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      })),
    };
  }

  function ensureConqueredFlagsLayer({ allowBeforeIdle = false } = {}) {
    try {
      if (!map) return;
      if (!allowBeforeIdle && typeof map.isStyleLoaded === 'function' && !map.isStyleLoaded()) return;
      if (!map.hasImage?.(CONQUERED_ICON)) {
        const iconCanvas = buildFlagIconCanvas();
        if (iconCanvas) {
          const ctx2d = iconCanvas.getContext('2d');
          const imgData = ctx2d.getImageData(0, 0, iconCanvas.width, iconCanvas.height);
          map.addImage?.(CONQUERED_ICON, imgData, { pixelRatio: 1.5 });
        }
      }
      if (!map.getSource?.(CONQUERED_SOURCE)) {
        map.addSource?.(CONQUERED_SOURCE, {
          type: 'geojson',
          data: buildConqueredGeoJson(),
        });
      }
      if (!map.getLayer?.(CONQUERED_LAYER)) {
        map.addLayer?.({
          id: CONQUERED_LAYER,
          type: 'symbol',
          source: CONQUERED_SOURCE,
          layout: {
            'icon-image': CONQUERED_ICON,
            'icon-anchor': 'bottom',
            'icon-allow-overlap': true,
            'icon-size': 0.92,
          },
        });
      }
      if (!flagLayerWired) {
        flagLayerWired = true;
        map.on?.('click', CONQUERED_LAYER, (e) => {
          const f = e?.features?.[0];
          if (!f) return;
          e.originalEvent?.stopPropagation?.();
          const coords = f.geometry?.coordinates;
          const props = f.properties || {};
          if (!Array.isArray(coords) || coords.length < 2) return;
          openPeakRegister({
            lng: Number(coords[0]),
            lat: Number(coords[1]),
            name: String(props.name || 'Area Peak'),
            ele: Number(props.ele || 0),
          });
        });
        map.on?.('mouseenter', CONQUERED_LAYER, () => {
          try { map.getCanvas().style.cursor = 'pointer'; } catch {}
        });
        map.on?.('mouseleave', CONQUERED_LAYER, () => {
          try { map.getCanvas().style.cursor = ''; } catch {}
        });
      }
    } catch {}
  }

  function refreshConqueredFlagsOnMap(opts) {
    ensureConqueredFlagsLayer(opts);
    try {
      map.getSource?.(CONQUERED_SOURCE)?.setData?.(buildConqueredGeoJson());
    } catch {}
  }

  // ---------------- Cloud Sync: Passport, Peak Register & Peer Summaries ----------------

  async function syncPassportFromSupabase() {
    const { myId } = getIdentity();
    if (!myId) return;
    const data = await callRpc('bibo_get_player_passport', { p_player_id: myId });
    if (!data || !Array.isArray(data.summits)) return;
    let changed = false;
    for (const s of data.summits) {
      const peakKey = String(s.peak_key || makePeakKey(Number(s.lng), Number(s.lat)));
      const day = String(s.summit_day || new Date(Number(s.ts) || Date.now()).toISOString().slice(0, 10));
      const key = `${day}:${peakKey}`;
      const prev = summitMap[key];
      const merged = {
        key,
        id: s.id || prev?.id || null,
        peakKey,
        peakName: String(s.peak_name || prev?.peakName || 'Area Peak'),
        ele: Math.round(Number(s.ele ?? prev?.ele ?? 0)),
        lat: Number(s.lat ?? prev?.lat),
        lng: Number(s.lng ?? prev?.lng),
        walkDistanceM: Number.isFinite(Number(s.walk_distance_m)) ? Number(s.walk_distance_m) : prev?.walkDistanceM ?? null,
        walkDurationS: Number.isFinite(Number(s.walk_duration_s)) ? Number(s.walk_duration_s) : prev?.walkDurationS ?? null,
        elevationGainM: Number.isFinite(Number(s.elevation_gain_m)) ? Number(s.elevation_gain_m) : prev?.elevationGainM ?? null,
        note: typeof s.note === 'string' ? s.note : prev?.note || '',
        photoUrl: typeof s.photo_url === 'string' ? s.photo_url : prev?.photoUrl || '',
        verified: Boolean(s.verified ?? true),
        isFirstAscent: Boolean(s.is_first_ascent),
        isNewKing: Boolean(prev?.isNewKing),
        summitDay: day,
        ts: Number(s.ts) || prev?.ts || Date.now(),
        routeCoords: prev?.routeCoords || null,
      };
      summitMap[key] = merged;
      changed = true;
    }
    if (changed) {
      persistSummits();
      renderSummitBadge();
      refreshConqueredFlagsOnMap();
      if (passportOpen) renderPassportPanel();
      onStatsChanged?.(computeStats());
    }
  }

  async function fetchPeakRegister(peakKey, { force = false } = {}) {
    if (!peakKey) return { peak: null, entries: [] };
    const cached = peakRegisterCache.get(peakKey);
    if (!force && cached && Date.now() - cached.fetchedAt < 30000) {
      return cached;
    }
    const data = await callRpc('bibo_get_peak_register', { p_peak_key: peakKey });
    if (data && typeof data === 'object') {
      const entry = {
        peak: data.peak || null,
        entries: Array.isArray(data.entries) ? data.entries : [],
        fetchedAt: Date.now(),
      };
      peakRegisterCache.set(peakKey, entry);
      onPeakCrownLoaded?.(peakKey, entry.peak);
      return entry;
    }
    return cached || { peak: null, entries: [] };
  }

  function getCachedPeakMeta(peakKey) {
    if (!peakKey || !peakRegisterCache.has(peakKey)) return undefined;
    return peakRegisterCache.get(peakKey)?.peak ?? null;
  }

  async function fetchPeerSummaries(playerIds) {
    const unique = Array.from(new Set((playerIds || []).filter((id) => typeof id === 'string' && id.length >= 4)));
    if (!unique.length) return;
    const rows = await callRpc('bibo_get_player_summaries', { p_player_ids: unique.slice(0, 60) });
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
      if (!r?.player_id) continue;
      peerSummaryCache.set(r.player_id, {
        summitCount: Number(r.summit_count || 0),
        uniquePeaks: Number(r.unique_peaks || 0),
        highestEle: Number(r.highest_ele || 0),
        highestPeakName: r.highest_peak_name || '',
        totalEleM: Number(r.total_ele_m || 0),
      });
    }
  }

  function getPeerSummary(playerId, livePeer = null) {
    const cached = peerSummaryCache.get(playerId);
    const liveCount = Number(livePeer?.summits || 0);
    const liveMax = Number(livePeer?.highestEle || 0);
    const summitCount = Math.max(cached?.summitCount || 0, liveCount);
    const highestEle = Math.max(cached?.highestEle || 0, liveMax);
    if (summitCount <= 0) return null;
    return {
      summitCount,
      uniquePeaks: cached?.uniquePeaks || summitCount,
      highestEle,
      highestPeakName: cached?.highestPeakName || '',
      rank: getRankForStats({ summitCount, highestEle }),
    };
  }

  // ---------------- Realtime Summit Flare & Cheer Broadcasts ----------------

  function broadcastSummitFlare(record) {
    const channel = getChannel?.();
    if (!channel || !record) return;
    const { myId, myName, currentAvatarUrl } = getIdentity();
    try {
      channel.send({
        type: 'broadcast',
        event: 'summit_flare',
        payload: {
          from: myId,
          name: myName,
          avatarUrl: currentAvatarUrl,
          peakKey: record.peakKey,
          peakName: record.peakName,
          ele: record.ele,
          lng: record.lng,
          lat: record.lat,
          isFirstAscent: Boolean(record.isFirstAscent),
          ts: Date.now(),
        },
      }).catch(() => {});
    } catch {}
  }

  function sendSummitCheer(targetId, peakName) {
    const channel = getChannel?.();
    if (!channel || !targetId) return;
    const { myId, myName } = getIdentity();
    try {
      channel.send({
        type: 'broadcast',
        event: 'summit_cheer',
        payload: {
          from: myId,
          to: targetId,
          name: myName,
          peakName: String(peakName || 'peak').slice(0, 60),
          ts: Date.now(),
        },
      }).catch(() => {});
    } catch {}
  }

  function hideFlareBanner() {
    clearTimeout(flareTimer);
    flareTimer = null;
    if (!flareBanner) return;
    closeAnimatedSurface(flareBanner, { durVar: '--toast-close', fallbackMs: 250, clearChildren: true });
  }

  function handleIncomingSummitFlare(payload) {
    const { myId } = getIdentity();
    if (!payload || !payload.from || payload.from === myId) return;
    const fromId = String(payload.from);
    const lng = Number(payload.lng);
    const lat = Number(payload.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
    const friend = isFriend?.(fromId);
    const gps = getGpsState?.();
    const distM = gps?.myLngLat ? haversineM(gps.myLngLat, [lng, lat]) : 0;
    if (!friend && distM > 80000) return; // Show all friend flares + nearby explorers within 80 km

    if (!flareBanner) return;
    clearTimeout(flareTimer);
    flareBanner.replaceChildren();

    const img = document.createElement('img');
    img.className = 'flare-avatar';
    img.src = typeof payload.avatarUrl === 'string' ? payload.avatarUrl : defaultAvatar;
    img.alt = String(payload.name || 'Walker');

    const body = document.createElement('div');
    body.className = 'flare-body';
    const title = document.createElement('div');
    title.className = 'flare-title';
    const peakName = String(payload.peakName || 'Area Peak').slice(0, 44);
    const eleStr = formatElevationM(Number(payload.ele));
    title.textContent = `${String(payload.name || 'Walker').slice(0, 20)} summited ${peakName}${eleStr ? ` (${eleStr})` : ''}!`;
    const sub = document.createElement('div');
    sub.className = 'flare-sub';
    sub.textContent = payload.isFirstAscent ? '★ FIRST ASCENT' : friend ? 'Friend on summit' : `${formatPeakDistance(distM)} away`;
    body.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'flare-actions';
    const cheerBtn = document.createElement('button');
    cheerBtn.type = 'button';
    cheerBtn.className = 'mini-btn gold';
    cheerBtn.textContent = '👏';
    cheerBtn.title = 'Cheer summit';
    cheerBtn.addEventListener('click', () => {
      sendSummitCheer(fromId, peakName);
      cheerBtn.textContent = '✓';
      cheerBtn.disabled = true;
      showToast(`Cheered ${String(payload.name || 'Walker').slice(0, 20)}!`);
    });
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'mini-btn primary';
    viewBtn.textContent = 'VIEW';
    viewBtn.addEventListener('click', () => {
      hideFlareBanner();
      map?.flyTo?.({ center: [lng, lat], zoom: 14.5, speed: 1.5 });
      openPeakRegister({ lng, lat, name: peakName, ele: Number(payload.ele || 0) });
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mini-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', hideFlareBanner);
    actions.append(cheerBtn, viewBtn, closeBtn);

    flareBanner.append(img, body, actions);
    openAnimatedSurface(flareBanner);
    flareTimer = setTimeout(hideFlareBanner, 9000);
  }

  function handleIncomingSummitCheer(payload) {
    const { myId } = getIdentity();
    if (!payload || payload.to !== myId || !payload.from || payload.from === myId) return;
    const who = String(payload.name || 'A friend').slice(0, 24);
    showToast(`👏 ${who} cheered your summit!`, 3200);
    try { navigator.vibrate?.(25); } catch {}
  }

  // ---------------- On-Device Shareable Field-Guide Postcard PNG ----------------

  async function generateSummitPostcardBlob(record) {
    const W = 1080;
    const H = 1350;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const g = c.getContext('2d');
    const { myName } = getIdentity();
    const stats = computeStats();

    // Paper backdrop
    g.fillStyle = '#f4eee2';
    g.fillRect(0, 0, W, H);

    // Subtle topographic rings background
    g.strokeStyle = 'rgba(20, 25, 20, 0.06)';
    g.lineWidth = 3;
    for (let r = 120; r <= 760; r += 76) {
      g.beginPath();
      g.ellipse(W * 0.78, H * 0.36, r * 1.15, r * 0.78, -0.25, 0, Math.PI * 2);
      g.stroke();
    }

    // Crisp brutalist outer frame
    g.fillStyle = '#141914';
    g.fillRect(46, 54, W - 80, H - 88);
    g.fillStyle = '#f4eee2';
    g.fillRect(34, 42, W - 80, H - 88);
    g.strokeStyle = '#141914';
    g.lineWidth = 8;
    g.strokeRect(34, 42, W - 80, H - 88);

    // Top header band
    g.fillStyle = '#141914';
    g.fillRect(34, 42, W - 80, 108);

    // Logo mark [B]
    g.fillStyle = '#f4b400';
    g.fillRect(68, 66, 60, 60);
    g.fillStyle = '#141914';
    g.font = '800 38px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('B', 98, 98);

    g.textAlign = 'left';
    g.fillStyle = '#f4eee2';
    g.font = '800 34px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.fillText('bibo.run', 148, 90);
    g.fillStyle = '#f4b400';
    g.font = '700 20px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.fillText('SUMMIT DISPATCH', 148, 122);

    g.textAlign = 'right';
    g.fillStyle = '#f4eee2';
    g.font = '700 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.fillText(formatDateShort(record.ts).toUpperCase(), W - 78, 98);

    // Visual Hero Box (Summit Photo OR Route Silhouette)
    const boxX = 76;
    const boxY = 192;
    const boxW = W - 164;
    const boxH = 470;
    g.fillStyle = '#141914';
    g.fillRect(boxX + 10, boxY + 10, boxW, boxH);
    g.fillStyle = '#fffaf0';
    g.fillRect(boxX, boxY, boxW, boxH);
    g.strokeStyle = '#141914';
    g.lineWidth = 6;
    g.strokeRect(boxX, boxY, boxW, boxH);

    let drewPhoto = false;
    if (record.photoUrl) {
      try {
        const img = await loadImageElement(record.photoUrl);
        g.save();
        g.beginPath();
        g.rect(boxX + 4, boxY + 4, boxW - 8, boxH - 8);
        g.clip();
        const scale = Math.max((boxW - 8) / img.width, (boxH - 8) / img.height);
        const dw = img.width * scale;
        const dh = img.height * scale;
        g.drawImage(img, boxX + (boxW - dw) / 2, boxY + (boxH - dh) / 2, dw, dh);
        g.restore();
        drewPhoto = true;
      } catch {}
    }

    if (!drewPhoto) {
      // Subtle coordinate grid
      g.strokeStyle = 'rgba(20,25,20,0.08)';
      g.lineWidth = 2;
      for (let gx = boxX + 80; gx < boxX + boxW; gx += 80) {
        g.beginPath();
        g.moveTo(gx, boxY);
        g.lineTo(gx, boxY + boxH);
        g.stroke();
      }
      for (let gy = boxY + 78; gy < boxY + boxH; gy += 78) {
        g.beginPath();
        g.moveTo(boxX, gy);
        g.lineTo(boxX + boxW, gy);
        g.stroke();
      }

      // Draw actual route trail silhouette if captured, else stylized mountain crest
      const pts = Array.isArray(record.routeCoords) && record.routeCoords.length >= 2 ? record.routeCoords : null;
      if (pts) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [x, y] of pts) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        const spanX = Math.max(0.0005, maxX - minX);
        const spanY = Math.max(0.0005, maxY - minY);
        const pad = 74;
        const scale = Math.min((boxW - pad * 2) / spanX, (boxH - pad * 2) / spanY);
        const offX = boxX + (boxW - spanX * scale) / 2;
        const offY = boxY + (boxH - spanY * scale) / 2;
        const proj = ([x, y]) => [offX + (x - minX) * scale, offY + (maxY - y) * scale];

        g.lineCap = 'round';
        g.lineJoin = 'round';
        g.beginPath();
        pts.forEach((p, idx) => {
          const [px, py] = proj(p);
          if (idx === 0) g.moveTo(px, py);
          else g.lineTo(px, py);
        });
        g.strokeStyle = '#141914';
        g.lineWidth = 18;
        g.stroke();
        g.strokeStyle = '#ff4d1a';
        g.lineWidth = 10;
        g.stroke();

        // Start marker (pine)
        const [sx, sy] = proj(pts[0]);
        g.fillStyle = '#1f6e43';
        g.strokeStyle = '#141914';
        g.lineWidth = 5;
        g.beginPath();
        g.arc(sx, sy, 14, 0, Math.PI * 2);
        g.fill();
        g.stroke();

        // Summit triangle (gold)
        const [ex, ey] = proj(pts[pts.length - 1]);
        g.fillStyle = '#f4b400';
        g.beginPath();
        g.moveTo(ex, ey - 24);
        g.lineTo(ex + 22, ey + 16);
        g.lineTo(ex - 22, ey + 16);
        g.closePath();
        g.fill();
        g.stroke();
      } else {
        // Stylized peak emblem
        const cx = boxX + boxW / 2;
        const cy = boxY + boxH / 2 + 24;
        g.fillStyle = '#f4b400';
        g.strokeStyle = '#141914';
        g.lineWidth = 8;
        g.beginPath();
        g.moveTo(cx, cy - 150);
        g.lineTo(cx + 180, cy + 110);
        g.lineTo(cx - 180, cy + 110);
        g.closePath();
        g.fill();
        g.stroke();
        g.fillStyle = '#fff';
        g.beginPath();
        g.moveTo(cx, cy - 150);
        g.lineTo(cx + 58, cy - 66);
        g.lineTo(cx + 16, cy - 84);
        g.lineTo(cx - 16, cy - 60);
        g.lineTo(cx - 58, cy - 66);
        g.closePath();
        g.fill();
        g.stroke();
      }
    }

    // Diagonal inked rubber stamp
    g.save();
    g.translate(boxX + boxW - 175, boxY + 94);
    g.rotate(-0.14);
    g.fillStyle = record.isFirstAscent ? '#f4b400' : '#1f6e43';
    g.strokeStyle = '#141914';
    g.lineWidth = 6;
    g.fillRect(-156, -34, 312, 68);
    g.strokeRect(-156, -34, 312, 68);
    g.fillStyle = record.isFirstAscent ? '#141914' : '#ffffff';
    g.font = '800 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(record.isFirstAscent ? '★ FIRST ASCENT' : 'SUMMITTED ✓', 0, 2);
    g.restore();

    // Elevation pill + Peak Name
    const eleY = 708;
    const eleLabel = formatElevationM(record.ele) || 'PEAK';
    g.fillStyle = '#f4b400';
    g.strokeStyle = '#141914';
    g.lineWidth = 6;
    g.fillRect(76, eleY, 260, 74);
    g.strokeRect(76, eleY, 260, 74);
    g.fillStyle = '#141914';
    g.font = '800 40px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(eleLabel, 206, eleY + 39);

    if (record.verified) {
      g.fillStyle = '#141914';
      g.fillRect(354, eleY + 12, 232, 50);
      g.fillStyle = '#f4b400';
      g.font = '800 22px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.fillText('GPS VERIFIED ✓', 470, eleY + 39);
    }

    // Peak title (auto-scaled)
    const pkTitle = (record.peakName || 'Area Peak').slice(0, 36);
    g.textAlign = 'left';
    g.fillStyle = '#141914';
    const titleSize = pkTitle.length > 22 ? 42 : 54;
    g.font = `800 ${titleSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    g.fillText(pkTitle, 76, 840);

    // Coordinates + note
    g.fillStyle = '#5a605a';
    g.font = '700 24px ui-monospace, SFMono-Regular, Menlo, monospace';
    const coordStr = Number.isFinite(record.lat) && Number.isFinite(record.lng)
      ? formatCoords(record.lng, record.lat)
      : 'bibo.run';
    g.fillText(coordStr, 76, 894);

    if (record.note) {
      g.fillStyle = '#141914';
      g.font = '700 26px ui-monospace, SFMono-Regular, Menlo, monospace';
      const quoted = `"${record.note.slice(0, 56)}${record.note.length > 56 ? '…' : ''}"`;
      g.fillText(quoted, 76, 948);
    }

    // 3-Column Stat Strip
    const stripY = 1000;
    const cols = [
      { label: 'DISTANCE', val: Number.isFinite(record.walkDistanceM) ? formatPeakDistance(record.walkDistanceM) : 'SUMMIT' },
      { label: 'TIME', val: formatDuration(record.walkDurationS) },
      { label: 'TOTAL PEAKS', val: `⛰ ${stats.summitCount}` },
    ];
    const colW = (boxW - 32) / 3;
    cols.forEach((col, i) => {
      const cx = 76 + i * (colW + 16);
      g.fillStyle = '#ffffff';
      g.strokeStyle = '#141914';
      g.lineWidth = 5;
      g.fillRect(cx, stripY, colW, 134);
      g.strokeRect(cx, stripY, colW, 134);
      g.textAlign = 'left';
      g.fillStyle = '#5a605a';
      g.font = '700 20px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.fillText(col.label, cx + 22, stripY + 40);
      g.fillStyle = '#141914';
      g.font = '800 36px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.fillText(col.val, cx + 22, stripY + 94);
    });

    // Footer bar: Explorer name + Rank + URL
    const footY = 1188;
    g.fillStyle = '#141914';
    g.fillRect(76, footY, boxW, 82);
    g.textAlign = 'left';
    g.fillStyle = '#f4eee2';
    g.font = '800 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.fillText(`${myName} · ${stats.rank.title}`, 106, footY + 44);
    g.textAlign = 'right';
    g.fillStyle = '#f4b400';
    g.font = '800 26px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.fillText('bibo.run', 76 + boxW - 28, footY + 44);

    return await new Promise((resolve, reject) => {
      c.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('postcard_failed'))), 'image/png');
    });
  }

  async function shareSummitCard(record) {
    if (!record) return;
    showToast('Rendering summit postcard...');
    try {
      const blob = await generateSummitPostcardBlob(record);
      const safeName = (record.peakName || 'summit').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28) || 'summit';
      const file = new File([blob], `bibo-${safeName}.png`, { type: 'image/png' });
      const url = new URL(`${location.origin}${location.pathname}`);
      if (Number.isFinite(record.lat) && Number.isFinite(record.lng)) {
        url.searchParams.set('lat', Number(record.lat).toFixed(6));
        url.searchParams.set('lng', Number(record.lng).toFixed(6));
        url.searchParams.set('focus', 'point');
        url.searchParams.set('label', `${record.peakName} (${formatElevationM(record.ele)})`.slice(0, 48));
      }
      const shareText = `⛰ Summited ${record.peakName} (${formatElevationM(record.ele)}) on bibo.run!`;

      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: `bibo.run — ${record.peakName}`,
            text: shareText,
            url: url.toString(),
          });
          showToast('Summit postcard shared!');
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }

      // Download fallback + clipboard copy
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = `bibo-${safeName}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
      try { await navigator.clipboard?.writeText?.(url.toString()); } catch {}
      showToast('Postcard saved! Link copied.');
    } catch {
      showToast('Could not generate postcard');
    }
  }

  // ---------------- Photo Upload for Summit Register ----------------

  async function uploadSummitPhoto(file) {
    await ensureAuthSession?.().catch(() => null);
    const token = getAuthToken?.();
    if (!token) throw new Error('Sign-in needed for photo upload');
    const blob = await compressSummitPhoto(file, 720);
    const { myId } = getIdentity();
    const filename = `${myId.slice(0, 12)}-${genId()}.jpg`;
    const res = await fetch(`${supabaseUrl}/storage/v1/object/${summitBucket}/${filename}`, {
      method: 'POST',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/jpeg',
      },
      body: blob,
    });
    if (!res.ok) throw new Error(`Photo upload failed (${res.status})`);
    return `${supabaseUrl}/storage/v1/object/public/${summitBucket}/${filename}`;
  }

  // ---------------- Lightbox Preview ----------------

  function openPhotoLightbox(url, caption = '') {
    if (!photoLightbox || !url) return;
    photoLightbox.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'lightbox-inner';
    const img = document.createElement('img');
    img.src = url;
    img.alt = caption || 'Summit photo';
    const bar = document.createElement('div');
    bar.className = 'lightbox-bar';
    const cap = document.createElement('span');
    cap.textContent = caption || 'Summit Photo';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mini-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', closePhotoLightbox);
    bar.append(cap, closeBtn);
    wrap.append(img, bar);
    wrap.addEventListener('click', (e) => e.stopPropagation());
    photoLightbox.appendChild(wrap);
    openAnimatedSurface(photoLightbox);
  }

  function closePhotoLightbox() {
    if (!photoLightbox) return;
    closeAnimatedSurface(photoLightbox, { durVar: '--modal-close-dur', fallbackMs: 150, clearChildren: true });
  }
  photoLightbox?.addEventListener('click', closePhotoLightbox);

  // ---------------- Summit Claimed Celebration Card (`#summit-modal`) ----------------

  function closeSummitModal() {
    modalOpen = false;
    activeModalRecord = null;
    closeAnimatedSurface(summitModal, { durVar: '--modal-close-dur', fallbackMs: 150, clearChildren: true });
  }

  function renderSummitModal(record, { verifyStatus = 'done', verifyError = '' } = {}) {
    if (!summitModal || !record) return;
    activeModalRecord = record;
    summitModal.replaceChildren();

    const stats = computeStats();

    // Header + Inked Stamp
    const top = document.createElement('div');
    top.className = 'summit-modal-top';
    const badgeCol = document.createElement('div');
    badgeCol.className = 'summit-stamp-row';
    const stamp = document.createElement('span');
    stamp.className = `summit-stamp${record.isFirstAscent ? ' pioneer' : ''}`;
    stamp.textContent = record.isFirstAscent ? '★ FIRST ASCENT' : 'SUMMITTED ✓';
    badgeCol.appendChild(stamp);

    if (record.isNewKing) {
      const kingTag = document.createElement('span');
      kingTag.className = 'summit-pill gold';
      kingTag.textContent = '👑 PEAK KING';
      badgeCol.appendChild(kingTag);
    }
    const verTag = document.createElement('span');
    verTag.className = `summit-pill${record.verified ? ' pine' : ''}`;
    verTag.textContent =
      verifyStatus === 'verifying'
        ? 'VERIFYING GPS…'
        : record.verified
          ? 'VERIFIED ✓'
          : 'LOCAL STAMP';
    badgeCol.appendChild(verTag);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mini-btn';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', 'Close summit card');
    closeBtn.addEventListener('click', closeSummitModal);
    top.append(badgeCol, closeBtn);

    const title = document.createElement('div');
    title.className = 'summit-modal-title';
    title.textContent = record.peakName || 'Area Peak';

    const sub = document.createElement('div');
    sub.className = 'summit-modal-sub';
    const eleStr = formatElevationM(record.ele);
    sub.textContent = `${eleStr}${stats.streakDays >= 2 ? ` · 🔥 ${stats.streakDays}-day streak` : ''} · ${stats.rank.title}`;

    // 3-stat strip
    const statGrid = document.createElement('div');
    statGrid.className = 'summit-stats-grid';
    const statItems = [
      { k: 'DISTANCE', v: Number.isFinite(record.walkDistanceM) ? formatPeakDistance(record.walkDistanceM) : 'AT PEAK' },
      { k: 'TIME', v: formatDuration(record.walkDurationS) },
      { k: 'SUMMITS', v: `⛰ ${stats.summitCount}` },
    ];
    for (const item of statItems) {
      const cell = document.createElement('div');
      cell.className = 'summit-stat-cell';
      const k = document.createElement('span');
      k.className = 'summit-stat-k';
      k.textContent = item.k;
      const v = document.createElement('span');
      v.className = 'summit-stat-v';
      v.textContent = item.v;
      cell.append(k, v);
      statGrid.appendChild(cell);
    }

    summitModal.append(top, title, sub, statGrid);

    if (verifyError && !record.verified) {
      const warn = document.createElement('div');
      warn.className = 'summit-verify-note';
      warn.textContent = verifyError;
      summitModal.appendChild(warn);
    }

    // Sign the Digital Summit Register (1-line note + optional summit photo)
    const regBox = document.createElement('form');
    regBox.className = 'summit-reg-form';
    const regLabel = document.createElement('div');
    regLabel.className = 'section-label';
    regLabel.textContent = 'SIGN THE SUMMIT REGISTER';

    const inputRow = document.createElement('div');
    inputRow.className = 'summit-reg-row';
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.maxLength = 140;
    noteInput.className = 'summit-note-input';
    noteInput.placeholder = 'Leave a note at the top (e.g. Windy up here!)';
    noteInput.value = record.note || '';

    const photoInput = document.createElement('input');
    photoInput.type = 'file';
    photoInput.accept = 'image/*';
    photoInput.capture = 'environment';
    photoInput.hidden = true;

    const photoBtn = document.createElement('button');
    photoBtn.type = 'button';
    photoBtn.className = 'mini-btn';
    photoBtn.textContent = record.photoUrl ? '📷 ✓' : '📷';
    photoBtn.title = 'Attach summit photo';
    photoBtn.addEventListener('click', () => photoInput.click());

    const signBtn = document.createElement('button');
    signBtn.type = 'submit';
    signBtn.className = 'mini-btn primary';
    signBtn.textContent = record.note ? 'UPDATE' : 'SIGN';

    inputRow.append(noteInput, photoBtn, signBtn);
    regBox.append(regLabel, inputRow, photoInput);

    let pendingPhotoUrl = record.photoUrl || '';
    const thumbRow = document.createElement('div');
    thumbRow.className = 'summit-photo-preview';
    const renderThumb = () => {
      thumbRow.replaceChildren();
      if (!pendingPhotoUrl) {
        thumbRow.classList.add('hidden');
        return;
      }
      thumbRow.classList.remove('hidden');
      const im = document.createElement('img');
      im.src = pendingPhotoUrl;
      im.alt = 'Summit photo';
      im.addEventListener('click', () => openPhotoLightbox(pendingPhotoUrl, record.peakName));
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'mini-btn';
      rm.textContent = 'Remove photo';
      rm.addEventListener('click', () => {
        pendingPhotoUrl = '';
        photoBtn.textContent = '📷';
        renderThumb();
      });
      thumbRow.append(im, rm);
    };
    renderThumb();
    regBox.appendChild(thumbRow);

    photoInput.addEventListener('change', async () => {
      const f = photoInput.files?.[0];
      photoInput.value = '';
      if (!f) return;
      photoBtn.disabled = true;
      photoBtn.textContent = '…';
      try {
        pendingPhotoUrl = await uploadSummitPhoto(f);
        photoBtn.textContent = '📷 ✓';
        renderThumb();
        showToast('Summit photo attached!');
      } catch (err) {
        photoBtn.textContent = '📷';
        showToast(err?.message || 'Photo upload failed');
      } finally {
        photoBtn.disabled = false;
      }
    });

    regBox.addEventListener('submit', async (e) => {
      e.preventDefault();
      const cleanNote = noteInput.value.trim().slice(0, 140);
      if (!cleanNote && !pendingPhotoUrl) {
        showToast('Write a short note or attach a photo');
        return;
      }
      signBtn.disabled = true;
      signBtn.textContent = '…';
      record.note = cleanNote;
      record.photoUrl = pendingPhotoUrl;
      summitMap[record.key] = record;
      persistSummits();

      if (record.id && getAuthToken?.()) {
        const res = await callRpc(
          'bibo_sign_summit_register',
          {
            p_summit_id: record.id,
            p_note: cleanNote || null,
            p_photo_url: pendingPhotoUrl || null,
          },
          { useUserAuth: true }
        );
        if (res?.ok) {
          peakRegisterCache.delete(record.peakKey);
          showToast('Signed the Summit Register!');
        } else if (res?.error === 'links_not_allowed_in_register') {
          showToast('Links are not allowed in the summit register');
          signBtn.disabled = false;
          signBtn.textContent = 'SIGN';
          return;
        } else {
          showToast('Saved note locally');
        }
      } else {
        showToast('Saved note to your Summit Passport');
      }
      signBtn.disabled = false;
      signBtn.textContent = 'SIGNED ✓';
    });

    summitModal.appendChild(regBox);

    // Next Quest Actions (Fix the "What Now?" Dead-End Loop)
    const nextLabel = document.createElement('div');
    nextLabel.className = 'section-label';
    nextLabel.textContent = 'WHAT NEXT?';
    const nextRow = document.createElement('div');
    nextRow.className = 'summit-next-row';

    const higherBtn = document.createElement('button');
    higherBtn.type = 'button';
    higherBtn.className = 'mini-btn gold';
    higherBtn.textContent = 'NEXT HIGHER →';
    higherBtn.title = 'Expand radius (10 → 25 → 50 km) to find a taller peak';
    higherBtn.addEventListener('click', () => {
      closeSummitModal();
      onStartNextPeak?.('higher', record, getUniqueConqueredPeaks());
    });

    const runnerBtn = document.createElement('button');
    runnerBtn.type = 'button';
    runnerBtn.className = 'mini-btn';
    runnerBtn.textContent = 'NEXT IN 5 KM';
    runnerBtn.title = 'Find the next highest distinct peak within 5 km';
    runnerBtn.addEventListener('click', () => {
      closeSummitModal();
      onStartNextPeak?.('runner_up', record, getUniqueConqueredPeaks());
    });

    nextRow.append(higherBtn, runnerBtn);

    if (
      Array.isArray(activeModalOrigin) &&
      Number.isFinite(activeModalOrigin[0]) &&
      Number.isFinite(activeModalOrigin[1]) &&
      Number.isFinite(record.lng) &&
      Number.isFinite(record.lat) &&
      haversineM(activeModalOrigin, [record.lng, record.lat]) >= 80
    ) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'mini-btn primary';
      backBtn.textContent = 'WALK BACK';
      backBtn.title = 'Route back to where you started';
      const originCopy = [activeModalOrigin[0], activeModalOrigin[1]];
      backBtn.addEventListener('click', () => {
        closeSummitModal();
        onStartWalkBack?.(originCopy, record);
      });
      nextRow.appendChild(backBtn);
    }

    // Share & Logbook Row
    const shareRow = document.createElement('div');
    shareRow.className = 'summit-next-row';

    const cardBtn = document.createElement('button');
    cardBtn.type = 'button';
    cardBtn.className = 'mini-btn primary';
    cardBtn.textContent = 'SHARE CARD';
    cardBtn.addEventListener('click', () => shareSummitCard(record));

    const regViewBtn = document.createElement('button');
    regViewBtn.type = 'button';
    regViewBtn.className = 'mini-btn';
    regViewBtn.textContent = 'LOGBOOK';
    regViewBtn.addEventListener('click', () => {
      closeSummitModal();
      openPeakRegister({ lng: record.lng, lat: record.lat, name: record.peakName, ele: record.ele });
    });

    shareRow.append(cardBtn, regViewBtn);

    // Quick Send Summit Card to Friends
    const friends = getFriends?.() || [];
    if (friends.length) {
      const friendBtn = document.createElement('button');
      friendBtn.type = 'button';
      friendBtn.className = 'mini-btn';
      friendBtn.textContent = 'SEND TO FRIEND';
      friendBtn.addEventListener('click', () => {
        let picker = summitModal.querySelector('.summit-friend-picker');
        if (picker) {
          picker.remove();
          return;
        }
        picker = document.createElement('div');
        picker.className = 'summit-friend-picker';
        for (const f of friends.slice(0, 8)) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'mini-btn';
          b.textContent = f.name;
          b.addEventListener('click', () => {
            if (sendSummitToFriend?.(f.id, record)) {
              b.textContent = `${f.name} ✓`;
              b.disabled = true;
            }
          });
          picker.appendChild(b);
        }
        summitModal.appendChild(picker);
      });
      shareRow.appendChild(friendBtn);
    }

    summitModal.append(nextLabel, nextRow, shareRow);

    if (!modalOpen) {
      closeOtherOverlays?.('summitModal');
      modalOpen = true;
      openAnimatedSurface(summitModal);
    }
  }

  // ---------------- Claim Summit Pipeline ----------------

  async function claimSummit(peak, { walk = null, manual = false } = {}) {
    if (!peak || !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat)) return null;
    const peakKey = makePeakKey(peak.lng, peak.lat);
    const today = new Date().toISOString().slice(0, 10);
    const key = `${today}:${peakKey}`;

    const existing = summitMap[key];
    if (existing && !manual) return existing;
    if (existing && existing.verified && manual) {
      activeModalOrigin = walk?.origin || null;
      renderSummitModal(existing, { verifyStatus: 'done' });
      return existing;
    }
    if (claimInFlightKey === key) return existing || null;
    claimInFlightKey = key;

    const gps = getGpsState?.() || {};
    const refWalk = walk || (getActiveWalk?.()?.kind === 'peak' ? getActiveWalk() : null);
    activeModalOrigin = refWalk?.origin || null;

    const walkDistanceM =
      Number.isFinite(refWalk?.trackedDistM) && refWalk.trackedDistM >= 50
        ? Math.round(refWalk.trackedDistM)
        : Number.isFinite(refWalk?.route?.distanceM)
          ? Math.round(refWalk.route.distanceM)
          : refWalk?.origin
            ? Math.round(haversineM(refWalk.origin, [peak.lng, peak.lat]))
            : null;
    const walkDurationS =
      Number.isFinite(refWalk?.startedAt) && Date.now() - refWalk.startedAt >= 10000
        ? Math.round((Date.now() - refWalk.startedAt) / 1000)
        : null;
    const elevationGainM =
      Number.isFinite(refWalk?.startEle) && Number.isFinite(peak.ele)
        ? Math.max(0, Math.round(peak.ele - refWalk.startEle))
        : null;

    const record = existing || {
      key,
      id: null,
      peakKey,
      peakName: String(peak.name || 'Area Peak').slice(0, 80),
      ele: Math.round(Number(peak.ele || 0)),
      lat: Number(peak.lat),
      lng: Number(peak.lng),
      walkDistanceM,
      walkDurationS,
      elevationGainM,
      note: '',
      photoUrl: '',
      verified: false,
      isFirstAscent: false,
      isNewKing: false,
      summitDay: today,
      ts: Date.now(),
      routeCoords: sampleCoordsForCard(refWalk?.route?.coords),
    };

    summitMap[key] = record;
    persistSummits();
    renderSummitBadge();
    refreshConqueredFlagsOnMap();

    try { navigator.vibrate?.([40, 60, 120]); } catch {}
    showToast(`⛰ SUMMIT REACHED! ${record.peakName} (${formatElevationM(record.ele)})`, 3600);
    renderSummitModal(record, { verifyStatus: 'verifying' });

    try {
      await ensureAuthSession?.();
      const livePos = gps.lastRealGpsLngLat || gps.myLngLat;
      const acc = Number(gps.lastGpsAccuracy || 30);
      if (livePos && !isDeviceVerified?.()) {
        await verifyRealDeviceForSpawn?.(livePos[0], livePos[1], acc, { announce: false, force: false });
      }
      const { myName, currentAvatarUrl } = getIdentity();
      if (livePos && callVerifyDevice) {
        const res = await callVerifyDevice({
          action: 'claim_summit',
          lat: livePos[1],
          lng: livePos[0],
          accuracy: acc,
          peakLat: record.lat,
          peakLng: record.lng,
          peakEle: record.ele,
          peakName: record.peakName,
          playerName: myName,
          playerAvatar: currentAvatarUrl,
          walkDistanceM: record.walkDistanceM,
          walkDurationS: record.walkDurationS,
          elevationGainM: record.elevationGainM,
        });

        if (res?.ok && res.summit) {
          record.id = res.summit.id || record.id;
          record.verified = true;
          record.isFirstAscent = Boolean(res.isFirstAscent || res.summit.is_first_ascent);
          record.isNewKing = Boolean(res.isNewKing);
          summitMap[key] = record;
          persistSummits();
          refreshConqueredFlagsOnMap();
          if (res.peak) {
            peakRegisterCache.delete(peakKey);
            onPeakCrownLoaded?.(peakKey, res.peak);
          }
          broadcastSummitFlare(record);
          onStatsChanged?.(computeStats());
          if (modalOpen && activeModalRecord?.key === key) {
            renderSummitModal(record, { verifyStatus: 'done' });
          }
          if (record.isFirstAscent) {
            showToast(`★ FIRST ASCENT CLAIMED on ${record.peakName}!`, 4000);
          } else if (record.isNewKing) {
            showToast(`👑 You are now King of ${record.peakName}!`, 3800);
          }
        } else {
          // Still broadcast local summit flare if connected, and explain why server verify skipped
          const reason = res?.error || 'Saved locally (GPS verify unavailable)';
          if (modalOpen && activeModalRecord?.key === key) {
            renderSummitModal(record, { verifyStatus: 'local', verifyError: reason });
          }
        }
      } else if (modalOpen && activeModalRecord?.key === key) {
        renderSummitModal(record, { verifyStatus: 'local' });
      }
    } catch {
      if (modalOpen && activeModalRecord?.key === key) {
        renderSummitModal(record, { verifyStatus: 'local', verifyError: 'Offline — stamped locally' });
      }
    } finally {
      claimInFlightKey = null;
    }
    return record;
  }

  // ---------------- Peak Info & Digital Summit Register Card (`#peak-card`) ----------------

  function closePeakRegister() {
    peakCardOpen = false;
    activePeakCardTarget = null;
    closeAnimatedSurface(peakCard, { durVar: '--modal-close-dur', fallbackMs: 150, clearChildren: true });
  }

  function renderPeakRegisterContent(peak, data, loading = false) {
    if (!peakCard || !peak) return;
    peakCard.replaceChildren();
    const peakKey = makePeakKey(peak.lng, peak.lat);
    const gps = getGpsState?.() || {};
    const distM = gps.hasRealGps && gps.myLngLat ? haversineM(gps.myLngLat, [peak.lng, peak.lat]) : peak.distM;

    const head = document.createElement('div');
    head.className = 'row-head';
    const meta = document.createElement('div');
    meta.className = 'row-meta';
    const tag = document.createElement('span');
    tag.className = 'focus-tag';
    tag.textContent = formatElevationM(peak.ele) || 'PEAK';
    const title = document.createElement('div');
    title.className = 'row-name';
    title.style.marginTop = '4px';
    title.textContent = peak.name || 'Area Peak';
    const sub = document.createElement('div');
    sub.className = 'row-sub';
    sub.textContent = Number.isFinite(distM)
      ? `${formatPeakDistance(distM)} away · ${formatCoords(peak.lng, peak.lat)}`
      : formatCoords(peak.lng, peak.lat);
    meta.append(tag, title, sub);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mini-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', closePeakRegister);
    head.append(meta, closeBtn);
    peakCard.appendChild(head);

    // Crown Strip (First Ascent Pioneer & King of the Peak)
    const crownBox = document.createElement('div');
    crownBox.className = 'peak-crown-box';
    const pkMeta = data?.peak;
    if (loading && !pkMeta) {
      const ld = document.createElement('div');
      ld.className = 'row-sub t-shimmer';
      ld.dataset.text = 'Loading summit register…';
      ld.textContent = 'Loading summit register…';
      crownBox.appendChild(ld);
    } else if (pkMeta) {
      const pioneerRow = document.createElement('div');
      pioneerRow.className = 'crown-row';
      const pAv = document.createElement('img');
      pAv.className = 'crown-avatar';
      pAv.src = pkMeta.first_player_avatar || defaultAvatar;
      pAv.alt = pkMeta.first_player_name || 'Pioneer';
      const pText = document.createElement('div');
      pText.className = 'crown-text';
      pText.textContent = `★ Pioneer: ${pkMeta.first_player_name || 'Explorer'}`;
      const pCount = document.createElement('span');
      pCount.className = 'summit-pill gold';
      pCount.textContent = `${pkMeta.total_ascents || 1}×`;
      pioneerRow.append(pAv, pText, pCount);
      crownBox.appendChild(pioneerRow);

      if (pkMeta.king_player_id && (pkMeta.king_count > 1 || pkMeta.king_player_id !== pkMeta.first_player_id)) {
        const kingRow = document.createElement('div');
        kingRow.className = 'crown-row';
        const kAv = document.createElement('img');
        kAv.className = 'crown-avatar';
        kAv.src = pkMeta.king_player_avatar || defaultAvatar;
        kAv.alt = pkMeta.king_player_name || 'King';
        const kText = document.createElement('div');
        kText.className = 'crown-text';
        kText.textContent = `👑 Peak King: ${pkMeta.king_player_name || 'Explorer'} (${pkMeta.king_count}×)`;
        kingRow.append(kAv, kText);
        crownBox.appendChild(kingRow);
      }
    } else {
      const unclaimed = document.createElement('div');
      unclaimed.className = 'crown-unclaimed';
      const uTitle = document.createElement('div');
      uTitle.className = 'crown-unclaimed-title';
      uTitle.textContent = '★ NO ONE HAS CLIMBED THIS YET';
      const uSub = document.createElement('div');
      uSub.className = 'crown-unclaimed-sub';
      uSub.textContent = 'Be first to the top — your name stays etched here forever as Pioneer.';
      unclaimed.append(uTitle, uSub);
      crownBox.appendChild(unclaimed);
    }
    peakCard.appendChild(crownBox);

    // Actions row
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const atSummitNow =
      gps.hasRealGps &&
      Number.isFinite(distM) &&
      distM <= 60 &&
      Number(gps.lastGpsAccuracy || 999) <= 100;

    if (atSummitNow && !hasClaimedPeakToday(peakKey)) {
      const claimBtn = document.createElement('button');
      claimBtn.type = 'button';
      claimBtn.className = 'mini-btn gold';
      claimBtn.textContent = '⛰ CLAIM SUMMIT';
      claimBtn.addEventListener('click', () => {
        closePeakRegister();
        claimSummit(peak, { manual: true });
      });
      actions.appendChild(claimBtn);
    }

    const walkBtn = document.createElement('button');
    walkBtn.type = 'button';
    walkBtn.className = 'mini-btn primary';
    walkBtn.textContent = 'WALK HERE';
    walkBtn.addEventListener('click', () => {
      closePeakRegister();
      onWalkToPeak?.(peak);
    });
    actions.appendChild(walkBtn);

    const todayRec = summitMap[`${new Date().toISOString().slice(0, 10)}:${peakKey}`];
    if (todayRec) {
      const stampBtn = document.createElement('button');
      stampBtn.type = 'button';
      stampBtn.className = 'mini-btn gold';
      stampBtn.textContent = 'MY STAMP';
      stampBtn.addEventListener('click', () => {
        closePeakRegister();
        renderSummitModal(todayRec, { verifyStatus: 'done' });
      });
      actions.appendChild(stampBtn);
    }
    peakCard.appendChild(actions);

    // Register Entries Feed
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const secLabel = document.createElement('div');
    secLabel.className = 'section-label';
    secLabel.textContent = `SUMMIT REGISTER (${entries.length})`;
    peakCard.appendChild(secLabel);

    const list = document.createElement('div');
    list.className = 'register-list';
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-note';
      empty.style.padding = '12px 6px';
      empty.textContent = loading ? 'Checking summit logbook…' : 'No entries in this tin yet. Be the first to sign at the top!';
      list.appendChild(empty);
    } else {
      for (const e of entries) {
        const row = document.createElement('div');
        row.className = 'register-entry';
        const topLine = document.createElement('div');
        topLine.className = 'register-entry-head';
        const av = document.createElement('img');
        av.className = 'register-avatar';
        av.src = e.player_avatar || defaultAvatar;
        av.alt = e.player_name || 'Walker';
        const who = document.createElement('span');
        who.className = 'register-who';
        who.textContent = e.player_name || 'Walker';
        const when = document.createElement('span');
        when.className = 'register-when';
        when.textContent = formatRelativeDate(e.ts);
        topLine.append(av, who);
        if (e.is_first_ascent) {
          const fa = document.createElement('span');
          fa.className = 'summit-pill gold';
          fa.textContent = '★ 1ST';
          topLine.appendChild(fa);
        }
        topLine.appendChild(when);
        row.appendChild(topLine);

        if (e.note) {
          const noteEl = document.createElement('div');
          noteEl.className = 'register-note';
          noteEl.textContent = e.note;
          row.appendChild(noteEl);
        }
        if (e.photo_url) {
          const ph = document.createElement('img');
          ph.className = 'register-photo';
          ph.src = e.photo_url;
          ph.alt = `${e.player_name || 'Summit'} photo`;
          ph.loading = 'lazy';
          ph.addEventListener('click', () => openPhotoLightbox(e.photo_url, `${peak.name || 'Peak'} — ${e.player_name || ''}`));
          row.appendChild(ph);
        }
        if (Number.isFinite(e.walk_distance_m) || Number.isFinite(e.walk_duration_s)) {
          const st = document.createElement('div');
          st.className = 'register-meta';
          const parts = [];
          if (Number.isFinite(e.walk_distance_m)) parts.push(formatPeakDistance(e.walk_distance_m));
          if (Number.isFinite(e.walk_duration_s)) parts.push(formatDuration(e.walk_duration_s));
          st.textContent = parts.join(' · ');
          row.appendChild(st);
        }
        list.appendChild(row);
      }
    }
    peakCard.appendChild(list);
  }

  async function openPeakRegister(peak) {
    if (!peak || !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat) || !peakCard) return;
    closeOtherOverlays?.('peakCard');
    activePeakCardTarget = peak;
    peakCardOpen = true;
    const peakKey = makePeakKey(peak.lng, peak.lat);
    const cached = peakRegisterCache.get(peakKey);
    renderPeakRegisterContent(peak, cached || null, !cached);
    openAnimatedSurface(peakCard);

    const fresh = await fetchPeakRegister(peakKey, { force: true });
    if (peakCardOpen && activePeakCardTarget && makePeakKey(activePeakCardTarget.lng, activePeakCardTarget.lat) === peakKey) {
      renderPeakRegisterContent(peak, fresh, false);
    }
  }

  // ---------------- Clickable `⛰ N` Summit Passport Drawer (`#passport-panel`) ----------------

  function closePassport() {
    passportOpen = false;
    closeAnimatedSurface(passportPanel, { durVar: '--dropdown-close-dur', fallbackMs: 150 });
    summitBadge?.classList.remove('active');
  }

  function renderPassportPanel() {
    if (!passportPanel) return;
    const body = passportPanel.querySelector('#passport-body');
    const rankEl = passportPanel.querySelector('#passport-rank');
    if (!body) return;
    body.replaceChildren();

    const stats = computeStats();
    const list = getAllSummitsSorted();
    if (rankEl) {
      rankEl.textContent = stats.streakDays >= 2
        ? `${stats.rank.title} · 🔥 ${stats.streakDays}D`
        : stats.rank.title;
    }

    // 4-Stat Summary Grid
    const grid = document.createElement('div');
    grid.className = 'passport-stats-grid';
    const cells = [
      { k: 'SUMMITS', v: String(stats.summitCount) },
      { k: 'UNIQUE', v: String(stats.uniquePeaks) },
      { k: 'HIGHEST', v: stats.highestEle > 0 ? formatElevationM(stats.highestEle) : '—' },
      { k: 'ELEV LOGGED', v: stats.totalEleM > 0 ? formatElevationM(stats.totalEleM) : '—' },
    ];
    for (const c of cells) {
      const box = document.createElement('div');
      box.className = 'summit-stat-cell';
      const k = document.createElement('span');
      k.className = 'summit-stat-k';
      k.textContent = c.k;
      const v = document.createElement('span');
      v.className = 'summit-stat-v';
      v.textContent = c.v;
      box.append(k, v);
      grid.appendChild(box);
    }
    body.appendChild(grid);

    // Map Flags Toggle Bar
    const toggleRow = document.createElement('div');
    toggleRow.className = 'passport-toggle-row';
    const tLabel = document.createElement('span');
    tLabel.className = 'row-sub';
    tLabel.textContent = 'Conquered gold flags on map';
    const tBtn = document.createElement('button');
    tBtn.type = 'button';
    tBtn.className = `mini-btn${showConqueredFlags ? ' gold' : ''}`;
    tBtn.textContent = showConqueredFlags ? 'FLAGS: ON' : 'FLAGS: OFF';
    tBtn.addEventListener('click', () => {
      showConqueredFlags = !showConqueredFlags;
      saveJson(flagsPrefKey, showConqueredFlags);
      refreshConqueredFlagsOnMap();
      renderPassportPanel();
    });
    toggleRow.append(tLabel, tBtn);
    body.appendChild(toggleRow);

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-note';
      empty.textContent = 'No summits stamped yet! Tap FIND PEAK to hike to the highest point within 5 km and earn your first stamp.';
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'mini-btn gold';
      goBtn.style.marginTop = '10px';
      goBtn.textContent = 'FIND HIGHEST PEAK';
      goBtn.addEventListener('click', () => {
        closePassport();
        onTriggerFindPeak?.();
      });
      const wrap = document.createElement('div');
      wrap.style.textAlign = 'center';
      wrap.append(empty, goBtn);
      body.appendChild(wrap);
      return;
    }

    const sec = document.createElement('div');
    sec.className = 'section-label';
    sec.textContent = `CONQUERED PEAKS (${list.length})`;
    body.appendChild(sec);

    for (const s of list) {
      const card = document.createElement('div');
      card.className = 'row-card passport-item';

      const head = document.createElement('div');
      head.className = 'row-head';
      const meta = document.createElement('div');
      meta.className = 'row-meta';
      const nameRow = document.createElement('div');
      nameRow.className = 'row-name';
      nameRow.textContent = `${s.peakName} · ${formatElevationM(s.ele)}`;
      const sub = document.createElement('div');
      sub.className = 'row-sub';
      const parts = [formatDateShort(s.ts)];
      if (Number.isFinite(s.walkDistanceM)) parts.push(formatPeakDistance(s.walkDistanceM));
      if (Number.isFinite(s.walkDurationS)) parts.push(formatDuration(s.walkDurationS));
      sub.textContent = parts.join(' · ');
      meta.append(nameRow, sub);

      const pills = document.createElement('div');
      pills.className = 'passport-pills';
      if (s.isFirstAscent) {
        const p = document.createElement('span');
        p.className = 'summit-pill gold';
        p.textContent = '★ 1ST';
        pills.appendChild(p);
      }
      if (s.verified) {
        const p = document.createElement('span');
        p.className = 'summit-pill pine';
        p.textContent = '✓';
        p.title = 'GPS Verified';
        pills.appendChild(p);
      }
      head.append(meta, pills);
      card.appendChild(head);

      if (s.note) {
        const n = document.createElement('div');
        n.className = 'register-note';
        n.textContent = `"${s.note}"`;
        card.appendChild(n);
      }

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      if (Number.isFinite(s.lng) && Number.isFinite(s.lat)) {
        const flyBtn = document.createElement('button');
        flyBtn.type = 'button';
        flyBtn.className = 'mini-btn primary';
        flyBtn.textContent = 'FLY & LOG';
        flyBtn.addEventListener('click', () => {
          closePassport();
          map?.flyTo?.({ center: [s.lng, s.lat], zoom: 14.8, speed: 1.6 });
          openPeakRegister({ lng: s.lng, lat: s.lat, name: s.peakName, ele: s.ele });
        });
        actions.appendChild(flyBtn);
      }
      const cardBtn = document.createElement('button');
      cardBtn.type = 'button';
      cardBtn.className = 'mini-btn gold';
      cardBtn.textContent = 'POSTCARD';
      cardBtn.addEventListener('click', () => shareSummitCard(s));
      actions.appendChild(cardBtn);
      card.appendChild(actions);

      body.appendChild(card);
    }
  }

  function openPassport() {
    if (!passportPanel) return;
    closeOtherOverlays?.('passport');
    passportOpen = true;
    summitBadge?.classList.add('active');
    renderPassportPanel();
    openAnimatedSurface(passportPanel);
    syncPassportFromSupabase();
  }

  function togglePassport() {
    if (passportOpen) closePassport();
    else openPassport();
  }

  // Event listeners
  summitBadge?.addEventListener('click', togglePassport);
  document.getElementById('btn-close-passport')?.addEventListener('click', closePassport);

  renderSummitBadge();

  return {
    makePeakKey,
    computeStats,
    getUniqueConqueredPeaks,
    hasClaimedPeakToday,
    claimSummit,
    syncPassportFromSupabase,
    fetchPeakRegister,
    getCachedPeakMeta,
    fetchPeerSummaries,
    getPeerSummary,
    openPeakRegister,
    closePeakRegister,
    openPassport,
    closePassport,
    closeSummitModal,
    closePhotoLightbox,
    hideFlareBanner,
    handleIncomingSummitFlare,
    handleIncomingSummitCheer,
    refreshConqueredFlagsOnMap,
    shareSummitCard,
    isSummitModalOpen: () => modalOpen,
    isPeakCardOpen: () => peakCardOpen,
    isPassportOpen: () => passportOpen,
    isLightboxOpen: () => Boolean(photoLightbox?.classList.contains('is-open')),
  };
}
