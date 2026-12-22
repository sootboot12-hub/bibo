// bibo.run — Realtime Server-Driven UI Engine
// 1. Applies cached config from localStorage at T=0 (zero theme flash).
// 2. Fetches latest config from Supabase PostgREST in parallel on boot.
// 3. Subscribes to Supabase Realtime (postgres_changes on bibo_ui_config) so
//    any change made in admin.html or Supabase Studio updates every open phone in ~100 ms.
// 4. Accepts same-origin postMessage previews from admin.html for 60fps live editing.

const STORAGE_KEY = 'bibo_ui_config_v1';
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const UNSAFE_CSS_RE = /(url\s*\(|@import|expression\s*\(|javascript:|<\/style)/i;
const MAP_STYLES = new Set(['liberty', 'bright', 'positron']);
const BANNER_TONES = new Set(['gold', 'blaze', 'pine', 'ink']);

export const DEFAULT_UI_CONFIG = Object.freeze({
  theme: {
    paper: '#f4eee2',
    ink: '#141914',
    gold: '#f4b400',
    blaze: '#ff4d1a',
    pine: '#1f6e43',
    muted: '#5a605a',
    radiusPx: 3,
    shadowPx: 5,
  },
  mapStyle: 'liberty',
  peakRadiusKm: 5,
  labels: {
    findPeak: 'FIND PEAK',
    findPeakSub: 'HIGHEST IN 5 KM',
    friends: 'FRIENDS',
    share: 'SHARE',
  },
  toggles: {
    showSearch: true,
    showFriends: true,
    showShare: true,
    showInstall: true,
    showAvatarDock: true,
    showVersion: true,
  },
  banner: {
    enabled: false,
    text: '',
    tone: 'gold',
    url: '',
  },
  customCss: '',
});

export function normalizeUiConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const t = src.theme && typeof src.theme === 'object' ? src.theme : {};
  const l = src.labels && typeof src.labels === 'object' ? src.labels : {};
  const g = src.toggles && typeof src.toggles === 'object' ? src.toggles : {};
  const b = src.banner && typeof src.banner === 'object' ? src.banner : {};

  const pickColor = (val, fallback) =>
    typeof val === 'string' && HEX_RE.test(val.trim()) ? val.trim() : fallback;
  const pickNum = (val, min, max, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
  };
  const pickStr = (val, maxLen, fallback) =>
    typeof val === 'string' && val.trim() ? val.trim().slice(0, maxLen) : fallback;

  const radiusKm = pickNum(src.peakRadiusKm, 1, 25, DEFAULT_UI_CONFIG.peakRadiusKm);
  const rawCss = typeof src.customCss === 'string' ? src.customCss.slice(0, 6000) : '';
  const safeCss = UNSAFE_CSS_RE.test(rawCss) ? '' : rawCss;

  let bannerUrl = '';
  if (typeof b.url === 'string' && b.url.trim()) {
    try {
      const u = new URL(b.url.trim(), 'https://bibo.run');
      if (u.protocol === 'https:' || u.protocol === 'http:') bannerUrl = u.toString();
    } catch {}
  }

  return {
    theme: {
      paper: pickColor(t.paper, DEFAULT_UI_CONFIG.theme.paper),
      ink: pickColor(t.ink, DEFAULT_UI_CONFIG.theme.ink),
      gold: pickColor(t.gold, DEFAULT_UI_CONFIG.theme.gold),
      blaze: pickColor(t.blaze, DEFAULT_UI_CONFIG.theme.blaze),
      pine: pickColor(t.pine, DEFAULT_UI_CONFIG.theme.pine),
      muted: pickColor(t.muted, DEFAULT_UI_CONFIG.theme.muted),
      radiusPx: pickNum(t.radiusPx, 0, 16, DEFAULT_UI_CONFIG.theme.radiusPx),
      shadowPx: pickNum(t.shadowPx, 0, 8, DEFAULT_UI_CONFIG.theme.shadowPx),
    },
    mapStyle: MAP_STYLES.has(src.mapStyle) ? src.mapStyle : DEFAULT_UI_CONFIG.mapStyle,
    peakRadiusKm: radiusKm,
    labels: {
      findPeak: pickStr(l.findPeak, 24, DEFAULT_UI_CONFIG.labels.findPeak),
      findPeakSub:
        typeof l.findPeakSub === 'string' && l.findPeakSub.trim()
          ? l.findPeakSub.trim().slice(0, 32)
          : `HIGHEST IN ${radiusKm} KM`,
      friends: pickStr(l.friends, 16, DEFAULT_UI_CONFIG.labels.friends),
      share: pickStr(l.share, 16, DEFAULT_UI_CONFIG.labels.share),
    },
    toggles: {
      showSearch: g.showSearch !== false,
      showFriends: g.showFriends !== false,
      showShare: g.showShare !== false,
      showInstall: g.showInstall !== false,
      showAvatarDock: g.showAvatarDock !== false,
      showVersion: g.showVersion !== false,
    },
    banner: {
      enabled: Boolean(b.enabled && typeof b.text === 'string' && b.text.trim()),
      text: typeof b.text === 'string' ? b.text.trim().slice(0, 140) : '',
      tone: BANNER_TONES.has(b.tone) ? b.tone : 'gold',
      url: bannerUrl,
    },
    customCss: safeCss,
  };
}

export function createLiveUiController({
  supabaseUrl,
  supabaseKey,
  getSupabaseClient,
  onConfigChange,
}) {
  let current = DEFAULT_UI_CONFIG;
  let dismissedBannerText = '';
  let styleEl = null;
  let rtChannel = null;

  function applyDom(cfg) {
    const root = document.documentElement;
    if (root?.style) {
      root.style.setProperty('--paper', cfg.theme.paper);
      root.style.setProperty('--ink', cfg.theme.ink);
      root.style.setProperty('--gold', cfg.theme.gold);
      root.style.setProperty('--blaze', cfg.theme.blaze);
      root.style.setProperty('--pine', cfg.theme.pine);
      root.style.setProperty('--muted', cfg.theme.muted);
      root.style.setProperty('--ui-radius', `${cfg.theme.radiusPx}px`);
      root.style.setProperty('--ui-shadow', `${cfg.theme.shadowPx}px`);
    }

    // Update theme-color meta tag for mobile status bar tint
    const themeMeta = document.querySelector?.('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', cfg.theme.paper);

    // Feature toggles
    document.getElementById('btn-open-search')?.classList.toggle('hidden', !cfg.toggles.showSearch);
    document.getElementById('btn-open-social')?.classList.toggle('hidden', !cfg.toggles.showFriends);
    document.getElementById('share-loc-btn')?.classList.toggle('hidden', !cfg.toggles.showShare);
    document.getElementById('avatar-dock')?.classList.toggle('hidden', !cfg.toggles.showAvatarDock);
    document.getElementById('app-version')?.classList.toggle('hidden', !cfg.toggles.showVersion);
    if (!cfg.toggles.showInstall) {
      document.getElementById('install-app-btn')?.classList.add('hidden');
    }

    // Static HUD labels
    const friendsLabel = document.getElementById('online-count');
    if (friendsLabel) friendsLabel.textContent = cfg.labels.friends;

    // Live announcement banner
    const bannerEl = document.getElementById('live-banner');
    const bannerTextEl = document.getElementById('live-banner-text');
    const bannerLinkEl = document.getElementById('live-banner-link');
    if (bannerEl && bannerTextEl) {
      const show = cfg.banner.enabled && cfg.banner.text && cfg.banner.text !== dismissedBannerText;
      bannerEl.classList.toggle('hidden', !show);
      bannerEl.dataset.tone = cfg.banner.tone;
      bannerTextEl.textContent = cfg.banner.text;
      if (bannerLinkEl) {
        if (cfg.banner.url) {
          bannerLinkEl.href = cfg.banner.url;
          bannerLinkEl.classList.remove('hidden');
        } else {
          bannerLinkEl.classList.add('hidden');
        }
      }
    }

    // Safe custom CSS overrides
    if (cfg.customCss) {
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'bibo-live-custom-css';
        document.head?.appendChild(styleEl);
      }
      styleEl.textContent = cfg.customCss;
    } else if (styleEl) {
      styleEl.textContent = '';
    }
  }

  function applyConfig(raw, { persist = true } = {}) {
    const prev = current;
    const next = normalizeUiConfig(raw);
    current = next;
    applyDom(next);
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch {}
    }
    try {
      onConfigChange?.(next, prev);
    } catch {}
    return next;
  }

  // Banner dismiss button
  document.getElementById('live-banner-close')?.addEventListener('click', () => {
    dismissedBannerText = current.banner.text;
    document.getElementById('live-banner')?.classList.add('hidden');
  });

  // 1. Apply cached config synchronously at T=0
  try {
    const cached = localStorage.getItem(STORAGE_KEY);
    if (cached) applyConfig(JSON.parse(cached), { persist: false });
    else applyDom(current);
  } catch {
    applyDom(current);
  }

  // 2. Fetch fresh config from PostgREST immediately in background
  async function fetchLatest() {
    try {
      const url = `${supabaseUrl}/rest/v1/bibo_ui_config?id=eq.default&select=config&limit=1`;
      const res = await fetch(url, {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          Accept: 'application/json',
        },
      });
      if (!res.ok) return null;
      const rows = await res.json();
      if (Array.isArray(rows) && rows[0]?.config) {
        return applyConfig(rows[0].config, { persist: true });
      }
    } catch {}
    return null;
  }

  // 3. Subscribe to Supabase Realtime postgres_changes for instant <100ms live UI pushes
  async function subscribeRealtime() {
    if (rtChannel) return rtChannel;
    try {
      const sb = await getSupabaseClient();
      rtChannel = sb
        .channel('bibo-live-ui-v1')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'bibo_ui_config', filter: 'id=eq.default' },
          (payload) => {
            const cfg = payload?.new?.config;
            if (cfg) applyConfig(cfg, { persist: true });
          }
        )
        .subscribe();
      return rtChannel;
    } catch {
      return null;
    }
  }

  // 4. Same-origin live preview messages from admin.html (60fps instant preview while dragging sliders!)
  window.addEventListener?.('message', (e) => {
    if (e.origin !== location.origin) return;
    if (e.data?.type === 'bibo-live-ui-preview' && e.data.config) {
      dismissedBannerText = '';
      applyConfig(e.data.config, { persist: false });
    }
  });

  return {
    getConfig: () => current,
    applyConfig,
    fetchLatest,
    subscribeRealtime,
  };
}
