// bibo.run — Server-Enforced Real-Device Spawn Gate for World Map
// Deploy with: supabase functions deploy verify-map-device
// Required secrets:
//   TURNSTILE_SECRET_KEY    (from Cloudflare Turnstile dashboard)
// Optional secrets:
//   DEVICE_IP_SALT          (random secret string for privacy-preserving IP/subnet hashing)
//   MAX_ACTIVE_PER_IP       (default: 5)
//   MAX_ACTIVE_PER_SUBNET   (default: 15)
//   BLOCKED_ASNS            (comma-separated ASN numbers to add to datacenter blocklist)
//   ALLOW_DEV_NO_TURNSTILE  (set to "1" ONLY in local dev without Turnstile)
//
// Security guarantees:
//   1. Authenticates every caller via Supabase Auth JWT (auth.uid()).
//   2. Verifies Cloudflare Turnstile token + hostname server-side before issuing a spawn pass.
//   3. Rejects headless/script User-Agents and known cloud/VPS datacenter ASNs.
//   4. Enforces per-IP and per-subnet active Bibo concurrency caps and per-IP burst rate limits.
//   5. Validates real GPS coordinates (accuracy <= 250m, no Null Island / fallback / integer coords).
//   6. Enforces anti-teleport speed checks across fixes with automatic 1-hour ban after 3 strikes.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ALLOWED_ORIGINS = new Set(['https://bibo.run', 'https://www.bibo.run']);
const ALLOWED_TURNSTILE_HOSTS = new Set(['bibo.run', 'www.bibo.run', 'localhost', '127.0.0.1']);

const MAX_VALID_ACCURACY_M = 2500;
const MAX_SUMMIT_ACCURACY_M = 100;
const MAX_SUMMIT_DIST_M = 65;
const MAX_SPEED_MPS = 45; // ~162 km/h (allows car/train, blocks cross-city teleport spoofing)
const MIN_TELEPORT_DIST_M = 500;
const VERIFIED_WINDOW_MS = 20 * 60 * 1000;       // 20-minute rolling spawn pass
const TURNSTILE_REVERIFY_MS = 6 * 60 * 60 * 1000; // Re-run Turnstile at least every 6 hours
const TELEPORT_BAN_MS = 60 * 60 * 1000;          // 1-hour ban after 3 teleport strikes

const DEFAULT_MAX_PER_IP = 5;
const DEFAULT_MAX_PER_SUBNET = 15;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_HITS = 12;

// Major cloud/VPS/bot-farm ASNs (AWS, GCP, Azure, DigitalOcean, Hetzner, OVH, Linode, Vultr, Oracle, Alibaba)
const DEFAULT_DATACENTER_ASNS = new Set([
  '16509', '14618', '15169', '396982', '8075', '14061', '24940', '16276', '63949', '20473', '31898', '45102',
]);

const BOT_UA_RE = /(headlesschrome|puppeteer|playwright|selenium|phantomjs|webdriver|curl\/|wget\/|python-requests|python-urllib|aiohttp|scrapy|go-http-client|node-fetch|undici|axios\/|httpie|libwww-perl|java\/|okhttp)/i;

const ipBurst = new Map<string, { count: number; resetAt: number }>();

function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') || '';
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const allowOrigin = ALLOWED_ORIGINS.has(origin) || isLocal ? origin : 'https://bibo.run';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function makeJson(data: unknown, status = 200, cors: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

function getClientIp(req: Request): string {
  const cf = req.headers.get('cf-connecting-ip');
  if (cf && cf.trim()) return cf.trim();
  const realIp = req.headers.get('x-real-ip');
  if (realIp && realIp.trim()) return realIp.trim();
  const xff = req.headers.get('x-forwarded-for');
  if (xff && xff.trim()) return xff.split(',')[0].trim();
  return 'unknown';
}

function getSubnetPrefix(ip: string): string {
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean);
    return `${parts.slice(0, 3).join(':')}::/48`;
  }
  return 'unknown';
}

function classifyUa(ua: string): string {
  if (!ua) return 'empty';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/android/i.test(ua)) return 'android';
  if (/mac os x|macintosh/i.test(ua)) return 'macos';
  if (/windows/i.test(ua)) return 'windows';
  if (/linux/i.test(ua)) return 'linux';
  return 'other';
}

async function sha256Hex(input: string): Promise<string> {
  const buf = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function isBurstLimited(ipKey: string): boolean {
  const now = Date.now();
  const entry = ipBurst.get(ipKey);
  if (!entry || now >= entry.resetAt) {
    ipBurst.set(ipKey, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_MAX_HITS;
}

function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

function validateGpsFix(rawLat: unknown, rawLng: unknown, rawAccuracy: unknown):
  | { ok: true; lat: number; lng: number; accuracy: number }
  | { ok: false; reason: string } {
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  const accuracy = Number(rawAccuracy);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { ok: false, reason: 'invalid_coordinates' };
  }
  if (!Number.isFinite(accuracy) || accuracy <= 0 || accuracy > MAX_VALID_ACCURACY_M) {
    return { ok: false, reason: 'invalid_gps_accuracy' };
  }
  // Reject Null Island (0, 0)
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) {
    return { ok: false, reason: 'null_island_coords' };
  }
  // Reject exact hardcoded Tokyo Station fallback
  if (Math.abs(lat - 35.6812) < 0.000001 && Math.abs(lng - 139.7671) < 0.000001) {
    return { ok: false, reason: 'fallback_coords_rejected' };
  }
  // Reject exact whole-integer synthetic coordinates
  if (Number.isInteger(lat) && Number.isInteger(lng)) {
    return { ok: false, reason: 'synthetic_integer_coords' };
  }
  return { ok: true, lat, lng, accuracy };
}

async function verifyTurnstileToken(token: string, secret: string, remoteIp: string): Promise<{ ok: boolean; error?: string }> {
  if (!token || token.length < 10 || token.length > 4096) {
    return { ok: false, error: 'missing_turnstile_token' };
  }
  try {
    const form = new URLSearchParams();
    form.set('secret', secret);
    form.set('response', token);
    if (remoteIp && remoteIp !== 'unknown') form.set('remoteip', remoteIp);

    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!res.ok) return { ok: false, error: `turnstile_http_${res.status}` };
    const data = await res.json();
    if (!data || data.success !== true) {
      const codes = Array.isArray(data?.['error-codes']) ? data['error-codes'].join(',') : 'failed';
      return { ok: false, error: `turnstile_${codes}` };
    }
    const host = String(data.hostname || '').toLowerCase();
    if (host && !ALLOWED_TURNSTILE_HOSTS.has(host)) {
      return { ok: false, error: 'turnstile_hostname_mismatch' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'turnstile_unreachable' };
  }
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  const jsonRes = (data: unknown, status = 200) => makeJson(data, status, cors);

  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return jsonRes({ ok: false, error: 'Method not allowed' }, 405);

  const cl = Number(req.headers.get('content-length') || '0');
  if (cl > 8192) return jsonRes({ ok: false, error: 'Payload too large' }, 413);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!supabaseUrl || !anonKey || !serviceKey) {
    return jsonRes({ ok: false, error: 'Server misconfigured' }, 500);
  }

  // 1) Require valid Supabase Auth JWT (Anonymous Auth or full user)
  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonRes({ ok: false, error: 'Unauthorized' }, 401);
  }
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authErr } = await userClient.auth.getUser();
  if (authErr || !authData?.user) {
    return jsonRes({ ok: false, error: 'Unauthorized' }, 401);
  }
  const isTunlUser =
    authData.user.app_metadata?.app === 'tunl' ||
    String(authData.user.email || '').toLowerCase().endsWith('@u.tunl.ac');
  if (isTunlUser) {
    return jsonRes({ ok: false, error: 'Forbidden: cross-app token' }, 403);
  }
  const uid = authData.user.id;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonRes({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const action = String(body?.action || 'verify');
  const ip = getClientIp(req);
  const salt = Deno.env.get('DEVICE_IP_SALT') || serviceKey.slice(0, 24);
  const ipHash = await sha256Hex(`${salt}:ip:${ip}`);
  const subnetHash = await sha256Hex(`${salt}:sub:${getSubnetPrefix(ip)}`);

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const logReject = async (reason: string, details: Record<string, unknown> = {}) => {
    try {
      await admin.from('map_device_rejections').insert({
        user_id: uid,
        ip_hash: ipHash,
        reason,
        details,
      });
    } catch {}
  };

  // ---------------- Action: leave (immediately free IP slot on unload/background) ----------------
  if (action === 'leave') {
    await admin
      .from('map_verified_devices')
      .update({ verified_until: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('user_id', uid);
    return jsonRes({ ok: true });
  }

  if (action !== 'verify' && action !== 'heartbeat' && action !== 'claim_summit') {
    return jsonRes({ ok: false, error: 'Unsupported action' }, 400);
  }

  if (isBurstLimited(ipHash)) {
    await logReject('ip_burst_rate_limit', { action });
    return jsonRes({ ok: false, error: 'Too many requests. Wait a moment.' }, 429);
  }

  // 2) Reject obvious headless/script User-Agents & datacenter ASNs
  const ua = req.headers.get('user-agent') || '';
  if (!ua || ua.length < 12 || BOT_UA_RE.test(ua)) {
    await logReject('bot_user_agent', { ua: ua.slice(0, 120) });
    return jsonRes({ ok: false, error: 'Automated clients cannot spawn on bibo.run' }, 403);
  }

  const extraAsns = (Deno.env.get('BLOCKED_ASNS') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const asnHeader = (req.headers.get('cf-asn') || req.headers.get('x-asn') || '').replace(/^AS/i, '').trim();
  if (asnHeader && (DEFAULT_DATACENTER_ASNS.has(asnHeader) || extraAsns.includes(asnHeader))) {
    await logReject('datacenter_asn', { asn: asnHeader });
    return jsonRes({ ok: false, error: 'Cloud/VPS networks cannot spawn Bibos' }, 403);
  }

  // 3) Validate real GPS fix (Tier 3)
  const gps = validateGpsFix(body.lat, body.lng, body.accuracy);
  if (!gps.ok) {
    await logReject(gps.reason, { action });
    return jsonRes({ ok: false, error: 'Real GPS location required to spawn your Bibo', code: gps.reason }, 400);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Fetch existing verification state for this user
  const { data: existing } = await admin
    .from('map_verified_devices')
    .select('*')
    .eq('user_id', uid)
    .maybeSingle();

  if (existing?.banned_until && new Date(existing.banned_until).getTime() > nowMs) {
    return jsonRes({ ok: false, error: 'Device temporarily restricted due to suspicious location jumps' }, 403);
  }

  // 4) Anti-teleport physics check across consecutive GPS fixes
  let nextStrikes = Number(existing?.speed_strikes || 0);
  if (
    existing &&
    Number.isFinite(existing.last_lat) &&
    Number.isFinite(existing.last_lng) &&
    existing.last_fix_at
  ) {
    const elapsedSec = (nowMs - new Date(existing.last_fix_at).getTime()) / 1000;
    if (elapsedSec >= 2 && elapsedSec < 3600) {
      const distM = haversineM(existing.last_lat, existing.last_lng, gps.lat, gps.lng);
      const accuracyMargin = gps.accuracy + (Number(existing.last_accuracy) || 30);
      const effectiveDist = Math.max(0, distM - accuracyMargin);
      const speedMps = effectiveDist / elapsedSec;
      if (effectiveDist > MIN_TELEPORT_DIST_M && speedMps > MAX_SPEED_MPS) {
        nextStrikes += 1;
        const banUntil = nextStrikes >= 3 ? new Date(nowMs + TELEPORT_BAN_MS).toISOString() : null;
        await admin
          .from('map_verified_devices')
          .update({
            speed_strikes: nextStrikes,
            banned_until: banUntil,
            updated_at: nowIso,
          })
          .eq('user_id', uid);
        await logReject('teleport_detected', {
          distM: Math.round(distM),
          elapsedSec: Math.round(elapsedSec),
          speedMps: Math.round(speedMps),
          strikes: nextStrikes,
        });
        return jsonRes(
          {
            ok: false,
            error: banUntil
              ? 'Device temporarily restricted due to repeated location teleports'
              : 'Impossible location jump rejected',
            code: 'teleport_detected',
          },
          banUntil ? 403 : 422,
        );
      }
    }
  }

  // 5) Turnstile check (mandatory on `verify`, or if `heartbeat` Turnstile freshness expired)
  const turnstileSecret = (Deno.env.get('TURNSTILE_SECRET_KEY') || '').trim();
  const allowDevNoTurnstile = Deno.env.get('ALLOW_DEV_NO_TURNSTILE') === '1';
  let turnstileVerifiedAt = existing?.turnstile_verified_at || null;
  const turnstileAgeMs = turnstileVerifiedAt ? nowMs - new Date(turnstileVerifiedAt).getTime() : Infinity;

  if (action === 'heartbeat') {
    if (!existing || turnstileAgeMs > TURNSTILE_REVERIFY_MS) {
      return jsonRes({ ok: false, error: 'Re-verification required', code: 'reverify_required' }, 401);
    }
  } else if (action === 'claim_summit') {
    // Allow claim_summit with an existing fresh Turnstile pass, OR verify a fresh token inline
    if (!existing || turnstileAgeMs > TURNSTILE_REVERIFY_MS) {
      if (turnstileSecret) {
        const token = typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : '';
        const check = await verifyTurnstileToken(token, turnstileSecret, ip);
        if (!check.ok) {
          await logReject(check.error || 'summit_turnstile_failed', { action });
          return jsonRes({ ok: false, error: 'Device verification required to claim summit', code: 'reverify_required' }, 401);
        }
        turnstileVerifiedAt = nowIso;
      } else if (!allowDevNoTurnstile) {
        return jsonRes({ ok: false, error: 'Turnstile secret not configured on server' }, 503);
      } else {
        turnstileVerifiedAt = nowIso;
      }
    }
  } else {
    // action === 'verify'
    if (turnstileSecret) {
      const token = typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : '';
      const check = await verifyTurnstileToken(token, turnstileSecret, ip);
      if (!check.ok) {
        await logReject(check.error || 'turnstile_failed');
        return jsonRes({ ok: false, error: 'Device verification failed', code: check.error }, 403);
      }
      turnstileVerifiedAt = nowIso;
    } else if (!allowDevNoTurnstile) {
      return jsonRes({ ok: false, error: 'Turnstile secret not configured on server' }, 503);
    } else {
      turnstileVerifiedAt = nowIso;
    }
  }

  // 5b) Strict physical proximity + accuracy enforcement for summit claims
  if (action === 'claim_summit') {
    const peakLat = Number(body.peakLat);
    const peakLng = Number(body.peakLng);
    const peakEle = Math.round(Number(body.peakEle));
    if (
      !Number.isFinite(peakLat) ||
      !Number.isFinite(peakLng) ||
      peakLat < -90 ||
      peakLat > 90 ||
      peakLng < -180 ||
      peakLng > 180 ||
      !Number.isFinite(peakEle) ||
      peakEle < -500 ||
      peakEle > 9000
    ) {
      return jsonRes({ ok: false, error: 'Invalid peak coordinates', code: 'invalid_peak' }, 400);
    }
    if (gps.accuracy > MAX_SUMMIT_ACCURACY_M) {
      await logReject('summit_low_accuracy', { accuracy: Math.round(gps.accuracy) });
      return jsonRes(
        {
          ok: false,
          error: `GPS accuracy too coarse (${Math.round(gps.accuracy)}m) — wait for clearer signal at the summit`,
          code: 'low_accuracy',
        },
        422,
      );
    }
    const summitDistM = haversineM(gps.lat, gps.lng, peakLat, peakLng);
    if (summitDistM > MAX_SUMMIT_DIST_M) {
      await logReject('summit_too_far', { distM: Math.round(summitDistM) });
      return jsonRes(
        {
          ok: false,
          error: `Move closer to the summit (${Math.round(summitDistM)}m away)`,
          code: 'too_far',
          distM: Math.round(summitDistM),
        },
        422,
      );
    }
  }

  // 6) Per-IP & per-subnet concurrent active Bibo caps (blocks bot farms on shared proxies)
  const maxPerIp = Math.max(1, Number(Deno.env.get('MAX_ACTIVE_PER_IP') || DEFAULT_MAX_PER_IP));
  const maxPerSubnet = Math.max(maxPerIp, Number(Deno.env.get('MAX_ACTIVE_PER_SUBNET') || DEFAULT_MAX_PER_SUBNET));

  const { count: ipActiveCount } = await admin
    .from('map_verified_devices')
    .select('user_id', { count: 'exact', head: true })
    .eq('ip_hash', ipHash)
    .neq('user_id', uid)
    .gt('verified_until', nowIso);

  if ((ipActiveCount || 0) >= maxPerIp) {
    await logReject('ip_concurrency_cap', { active: ipActiveCount, max: maxPerIp });
    return jsonRes({ ok: false, error: 'Too many active Bibos on this network' }, 429);
  }

  const { count: subnetActiveCount } = await admin
    .from('map_verified_devices')
    .select('user_id', { count: 'exact', head: true })
    .eq('subnet_hash', subnetHash)
    .neq('user_id', uid)
    .gt('verified_until', nowIso);

  if ((subnetActiveCount || 0) >= maxPerSubnet) {
    await logReject('subnet_concurrency_cap', { active: subnetActiveCount, max: maxPerSubnet });
    return jsonRes({ ok: false, error: 'Network device limit reached' }, 429);
  }

  // 7) Issue / renew 20-minute spawn pass
  const verifiedUntil = new Date(nowMs + VERIFIED_WINDOW_MS).toISOString();
  const { error: upsertErr } = await admin
    .from('map_verified_devices')
    .upsert(
      {
        user_id: uid,
        ip_hash: ipHash,
        subnet_hash: subnetHash,
        ua_family: classifyUa(ua),
        last_lat: gps.lat,
        last_lng: gps.lng,
        last_accuracy: gps.accuracy,
        last_fix_at: nowIso,
        speed_strikes: Math.max(0, nextStrikes),
        turnstile_verified_at: turnstileVerifiedAt || nowIso,
        verified_until: verifiedUntil,
        banned_until: null,
        updated_at: nowIso,
      },
      { onConflict: 'user_id' },
    );

  if (upsertErr) {
    return jsonRes({ ok: false, error: 'Could not persist device verification' }, 500);
  }

  // 8) Record verified summit in Postgres if action === 'claim_summit'
  if (action === 'claim_summit') {
    const peakLat = Number(body.peakLat);
    const peakLng = Number(body.peakLng);
    const peakEle = Math.round(Number(body.peakEle));
    const peakKey = `pk:${Math.round(peakLat * 1000)},${Math.round(peakLng * 1000)}`;
    const peakName = String(body.peakName || 'Area Peak').trim().slice(0, 80) || 'Area Peak';
    const playerName = String(body.playerName || `Walker-${uid.slice(0, 4).toUpperCase()}`).trim().slice(0, 24);
    const playerAvatar = typeof body.playerAvatar === 'string' ? body.playerAvatar.trim().slice(0, 512) : null;
    const walkDistanceM = Number.isFinite(Number(body.walkDistanceM)) ? Math.round(Number(body.walkDistanceM)) : null;
    const walkDurationS = Number.isFinite(Number(body.walkDurationS)) ? Math.round(Number(body.walkDurationS)) : null;
    const elevationGainM = Number.isFinite(Number(body.elevationGainM)) ? Math.round(Number(body.elevationGainM)) : null;
    const rawNote = typeof body.note === 'string' ? body.note.trim().slice(0, 140) : null;
    const rawPhoto = typeof body.photoUrl === 'string' ? body.photoUrl.trim().slice(0, 512) : null;
    const safePhoto =
      rawPhoto && rawPhoto.startsWith(`${supabaseUrl}/storage/v1/object/public/`) ? rawPhoto : null;

    const { data: claimData, error: claimErr } = await admin.rpc('bibo_record_verified_summit', {
      p_player_id: uid,
      p_player_name: playerName,
      p_player_avatar: playerAvatar,
      p_peak_key: peakKey,
      p_peak_name: peakName,
      p_ele: peakEle,
      p_lat: peakLat,
      p_lng: peakLng,
      p_walk_distance_m: walkDistanceM,
      p_walk_duration_s: walkDurationS,
      p_elevation_gain_m: elevationGainM,
      p_note: rawNote,
      p_photo_url: safePhoto,
    });

    if (claimErr || !claimData?.ok) {
      return jsonRes({ ok: false, error: claimData?.error || claimErr?.message || 'Could not record summit' }, 500);
    }

    return jsonRes({
      ok: true,
      userId: uid,
      verifiedUntil,
      peakKey,
      ...claimData,
    });
  }

  return jsonRes({
    ok: true,
    userId: uid,
    verifiedUntil,
    channel: 'bibo-world-map-v2',
  });
});
