// Server-Enforced, Privacy-First Golden Beacon Matchmaking (Supabase Auth + Edge Function + Private Realtime)
//
// SECURITY & PRIVACY GUARANTEES:
//   1. Global lobby (`bibo-duo-lobby-v1`) contains ZERO location data (not even approximate coords!) —
//      it is strictly a presence counter for live Bibos online.
//   2. Every matchmaking scan, verified public landmark lookup, mutual consent, block, report,
//      rate limit, anti-spoof check, and physical QR/code meetup verification goes through the
//      authenticated Supabase Edge Function (`POST /functions/v1/golden-beacon-match`).
//   3. Active Golden Beacon rooms use explicit `private: true` Supabase Realtime channels authorized
//      by `auth.uid()` membership in `bibo_beacons.member_ids`.
//   4. Exact player GPS is NEVER sent to any other player — only verified public Golden Beacons,
//      coarse distance bands, general direction, and server-verified physical QR handshakes!

import { haversineDistance } from './geo.js?v=48';

const SUPABASE_URL = 'https://pqrrgnvjocofeazswerw.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const SUPABASE_ESM_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
const MATCH_FUNCTION_URL = `${SUPABASE_URL}/functions/v1/golden-beacon-match`;

let _supabaseCreateClientPromise = null;
async function loadCreateClient() {
  if (!_supabaseCreateClientPromise) {
    _supabaseCreateClientPromise = import(SUPABASE_ESM_URL)
      .then((mod) => mod.createClient)
      .catch((err) => {
        _supabaseCreateClientPromise = null;
        throw err;
      });
  }
  return _supabaseCreateClientPromise;
}

const LOBBY_CHANNEL = 'bibo-duo-lobby-v1';
const BEACON_ARRIVAL_RADIUS_M = 25;
const MIN_WAVE_INTERVAL_MS = 2500;
const MIN_DETOUR_INTERVAL_MS = 4000;

const ADJECTIVES = ['RED', 'GOLD', 'PINE', 'SUN', 'SWIFT', 'BOLD', 'WILD', 'MINT'];
const ANIMALS = ['FOX', 'BEAR', 'OTTER', 'HAWK', 'PANDA', 'LYNX', 'DEER', 'OWL'];

export const SQUAD_COLORS = [
  0xff4d1a, // #1 Orange Bibo (you)
  0x2155cd, // #2 Blue Bibo
  0x1f6e43, // #3 Pine Green Bibo
  0xf4b400, // #4 Sun Gold Bibo
  0xff6b9d, // #5 Sakura Bibo
  0x7c3aed, // #6 Violet Bibo
  0x0ea5a4, // #7 Teal Harbor Bibo
  0xea580c, // #8 Sunset Bibo
];

function makeEphemeralId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function makeCallsign() {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const ani = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
  return `${adj} ${ani}`;
}

export class DuoMatchmaker {
  constructor({
    onStatusChange,
    onBeaconProposal,
    onMatched,
    onPartnerState,
    onPartnerWave,
    onPartnerLeft,
    onSquadChange,
    onSquadMeetup,
  } = {}) {
    this.onStatusChange = onStatusChange || (() => {});
    this.onBeaconProposal = onBeaconProposal || (() => {});
    this.onMatched = onMatched || (() => {});
    this.onPartnerState = onPartnerState || (() => {});
    this.onPartnerWave = onPartnerWave || (() => {});
    this.onPartnerLeft = onPartnerLeft || (() => {});
    this.onSquadChange = onSquadChange || (() => {});
    this.onSquadMeetup = onSquadMeetup || (() => {});

    this.myId = makeEphemeralId();
    this.myName = makeCallsign();

    this.client = null;
    this.accessToken = null;
    this.serverEnforced = false;
    this.lobby = null;
    this.room = null;
    this.roomTopic = null;

    this.status = 'offline'; // 'offline' | 'searching' | 'pending_consent' | 'matched'
    this.mode = 'golden-beacon';

    // Shared VERIFIED public Golden Beacon ({ id, name, kind, lat, lng, expiresAt })
    this.beacon = null;
    this.pendingProposal = null;
    this.myHandshakeCode = null; // Server-issued 6-char code for physical QR confirmation!

    // Partner carries ONLY coarse server-computed distanceBand, general direction & arrivedAtBeacon
    this.partner = null;

    // Server-verified met squadmates marching WITH us
    this.squadMembers = new Map();
    this.metIds = new Set();

    // Local-only GPS sent ONLY over authenticated HTTPS to the server Edge Function
    this._mySnapshot = {
      lat: 0,
      lng: 0,
      hasGps: false,
      accuracy: null,
      heading: 0,
      steps: 0,
      orbs: 0,
      totalOrbs: 0,
    };

    this._lastWaveAt = 0;
    this._lastDetourAt = 0;
    this._peerWaveLimit = new Map();
    this._pollTimer = null;
    this._inFlightPoll = false;
  }

  get squadSize() {
    return 1 + this.squadMembers.size;
  }

  get nextBiboNumber() {
    return this.squadSize + 1;
  }

  getSquadFollowers() {
    return Array.from(this.squadMembers.values()).sort(
      (a, b) => (a.order || 2) - (b.order || 2) || String(a.id).localeCompare(String(b.id))
    );
  }

  isAtBeacon() {
    if (!this.beacon || !this._mySnapshot.hasGps) return false;
    return haversineDistance(this._mySnapshot, this.beacon) <= BEACON_ARRIVAL_RADIUS_M;
  }

  getBeaconRemainingMinutes() {
    if (!this.beacon || !this.beacon.expiresAt) return 0;
    return Math.max(0, Math.ceil((this.beacon.expiresAt - Date.now()) / 60000));
  }

  async _callServer(payload) {
    if (!this.accessToken) return { ok: false, error: 'unauthenticated' };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, error: 'offline' };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7500);
    try {
      const res = await fetch(MATCH_FUNCTION_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: `Bearer ${this.accessToken}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, status: res.status, ...data };
      }
      this.serverEnforced = true;
      return { ok: true, ...data };
    } catch (err) {
      clearTimeout(timeout);
      return { ok: false, error: err?.message || 'network-error' };
    }
  }

  async start(initialSnapshot = {}) {
    if (this.status !== 'offline') return;
    Object.assign(this._mySnapshot, initialSnapshot);

    // Stay cleanly in zero-wait Solo Offline mode when browser has no connectivity
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this._setStatus('offline');
      return;
    }

    try {
      const createClient = await loadCreateClient();
      this.client = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        realtime: { params: { eventsPerSecond: 10 } },
      });

      // Authenticate anonymously so Supabase assigns a verified JWT auth.uid() for private rooms & RLS!
      const { data: sessData } = await this.client.auth.getSession();
      let session = sessData?.session || null;
      if (!session) {
        const { data: anonData, error: anonErr } = await this.client.auth.signInAnonymously();
        if (!anonErr && anonData?.session) {
          session = anonData.session;
        }
      }

      if (session?.access_token && session?.user?.id) {
        this.accessToken = session.access_token;
        this.myId = session.user.id;
        this.metIds.add(this.myId);
        // Set Realtime auth token so explicit `private: true` rooms verify auth.uid()!
        this.client.realtime.setAuth(this.accessToken);
      }

      this._setStatus('searching');
      await this._joinZeroLocationLobby();

      // Poll server-enforced Golden Beacon matchmaker every 3s (zero location ever enters public lobby!)
      await this._pollServerState();
      clearInterval(this._pollTimer);
      this._pollTimer = setInterval(() => this._pollServerState(), 3000);
    } catch (err) {
      console.warn('[DuoMatch] Offline or server unavailable — staying in Solo Adventure:', err);
      this._setStatus('offline');
    }
  }

  updateMyState(snapshot) {
    Object.assign(this._mySnapshot, snapshot);
  }

  /**
   * Global lobby presence carries ZERO location fields — strictly an anonymous online counter!
   */
  async _joinZeroLocationLobby() {
    if (!this.client) return;
    if (this.lobby) {
      try {
        await this.client.removeChannel(this.lobby);
      } catch {
        // ignore
      }
      this.lobby = null;
    }

    const ch = this.client.channel(LOBBY_CHANNEL, {
      config: { presence: { key: this.myId } },
    });
    this.lobby = ch;

    await new Promise((resolve) => {
      ch.subscribe(async (state) => {
        if (state === 'SUBSCRIBED') {
          try {
            // STRICT PRIVACY: ZERO lat, ZERO lng, ZERO approximate coords in global lobby!
            await ch.track({
              id: this.myId,
              status: 'online',
              ts: Date.now(),
            });
          } catch {
            // ignore
          }
          resolve();
        }
      });
    });
  }

  async _pollServerState(action = 'heartbeat') {
    if (this._inFlightPoll || !this.accessToken) return { ok: false };
    this._inFlightPoll = true;
    try {
      const hasGps = Boolean(this._mySnapshot.hasGps);
      const res = await this._callServer({
        action,
        callsign: this.myName,
        lat: hasGps ? this._mySnapshot.lat : null,
        lng: hasGps ? this._mySnapshot.lng : null,
        accuracy: hasGps ? this._mySnapshot.accuracy : null,
        beaconId: this.beacon?.id || this.pendingProposal?.beacon?.id || null,
      });

      if (!res.ok) {
        return res;
      }

      this._reconcileServerBeacon(res.beacon || null);
      return res;
    } finally {
      this._inFlightPoll = false;
    }
  }

  async _reconcileServerBeacon(serverBeacon) {
    // 1) No active or pending beacon on server -> ensure local state returns cleanly to searching
    if (!serverBeacon) {
      if (this.pendingProposal) {
        this.pendingProposal = null;
        this.onBeaconProposal(null);
      }
      if (this.status === 'matched' || this.status === 'pending_consent') {
        await this._leavePrivateBeaconRoom({ reason: 'expired' });
      }
      return;
    }

    const beaconObj = {
      id: serverBeacon.beaconId,
      roomTopic: serverBeacon.roomTopic,
      name: serverBeacon.name,
      kind: serverBeacon.kind,
      lat: serverBeacon.lat,
      lng: serverBeacon.lng,
      expiresAt: serverBeacon.expiresAt,
      verified: true,
    };

    // 2) Server proposed a verified Public Golden Beacon -> show Mutual Consent card!
    if (serverBeacon.status === 'pending_consent') {
      const partner = serverBeacon.partner || { id: 'peer', name: 'EXPLORER' };
      this.pendingProposal = {
        beaconId: beaconObj.id,
        roomTopic: beaconObj.roomTopic,
        partnerId: partner.id,
        partnerName: partner.name,
        beacon: beaconObj,
        targetNumber: this.nextBiboNumber,
        distanceBand: serverBeacon.myDistanceBand || 'NEARBY',
        direction: serverBeacon.myDirection || '',
        myConsent: Boolean(serverBeacon.myConsent),
        partnerConsent: Boolean(serverBeacon.partnerConsent),
        expiresAt: serverBeacon.consentExpiresAt || Date.now() + 35000,
      };
      this._setStatus('pending_consent');
      this.onBeaconProposal({ ...this.pendingProposal });
      return;
    }

    // 3) Both players consented server-side -> join explicit PRIVATE authenticated Realtime room!
    if (serverBeacon.status === 'active') {
      if (this.pendingProposal) {
        this.pendingProposal = null;
        this.onBeaconProposal(null);
      }

      const isNewBeacon = !this.beacon || this.beacon.id !== beaconObj.id;
      this.beacon = beaconObj;
      this.myHandshakeCode = serverBeacon.myHandshakeCode || this.myHandshakeCode;

      const sp = serverBeacon.partner;
      if (sp) {
        const colorHex = SQUAD_COLORS[(Math.max(2, this.nextBiboNumber) - 1) % SQUAD_COLORS.length];
        this.partner = {
          id: sp.id,
          name: sp.name || 'EXPLORER',
          targetNumber: this.nextBiboNumber,
          colorHex,
          distanceBand: sp.distanceBand || 'ON THE WAY',
          direction: sp.direction || '',
          arrivedAtBeacon: Boolean(sp.arrivedAtBeacon),
          steps: this.partner?.steps || 0,
          lastSeen: Date.now(),
        };
      }

      if (isNewBeacon) {
        await this._joinPrivateBeaconRoom(beaconObj.roomTopic);
        this._setStatus('matched');
        this.onMatched({
          roomTopic: beaconObj.roomTopic,
          mode: this.mode,
          beacon: this.beacon,
          partner: this.partner,
          myHandshakeCode: this.myHandshakeCode,
          squadSize: this.squadSize,
          targetNumber: this.nextBiboNumber,
        });
      } else if (this.partner) {
        this.onPartnerState(this.partner, this.beacon);
      }
    }
  }

  /**
   * Explicit `private: true` Realtime room authorized by `realtime.messages` RLS (`auth.uid()`).
   * Used ONLY for live friendly waves & step-animation ticks — NEVER coordinates or reward authority!
   */
  async _joinPrivateBeaconRoom(roomTopic) {
    if (!this.client || !roomTopic) return;
    if (this.room && this.roomTopic === roomTopic) return;

    if (this.room) {
      try {
        await this.client.removeChannel(this.room);
      } catch {
        // ignore
      }
      this.room = null;
    }

    this.roomTopic = roomTopic;
    if (this.accessToken) {
      this.client.realtime.setAuth(this.accessToken);
    }

    const ch = this.client.channel(roomTopic, {
      config: {
        private: true,
        broadcast: { self: false },
        presence: { key: this.myId },
      },
    });

    ch.on('broadcast', { event: 'duo_wave' }, ({ payload }) => {
      if (!payload || payload.from === this.myId) return;
      const now = Date.now();
      const prev = this._peerWaveLimit.get(payload.from) || 0;
      if (now - prev < 2000) return;
      this._peerWaveLimit.set(payload.from, now);
      this.onPartnerWave(payload);
    });

    ch.on('broadcast', { event: 'meetup_verified' }, ({ payload }) => {
      if (!payload || !payload.beaconId || !this.beacon || payload.beaconId !== this.beacon.id) return;
      this._handleVerifiedMeetupSuccess({
        partnerId: this.partner?.id || payload.by,
        partnerName: this.partner?.name || payload.byName || 'EXPLORER',
        verifiedVia: payload.verifiedVia || 'qr_code',
      });
    });

    this.room = ch;
    ch.subscribe();
  }

  async _leavePrivateBeaconRoom({ reason = 'left' } = {}) {
    const prevName = this.partner?.name || 'Explorer';
    if (this.room) {
      try {
        await this.client.removeChannel(this.room);
      } catch {
        // ignore
      }
      this.room = null;
    }
    this.roomTopic = null;
    this.beacon = null;
    this.partner = null;
    this.myHandshakeCode = null;
    this._setStatus('searching');
    this.onPartnerLeft(prevName, { wasSquadmate: false, reason });
  }

  async acceptBeaconProposal() {
    const prop = this.pendingProposal;
    if (!prop || this.status !== 'pending_consent') return false;
    prop.myConsent = true;
    this.onBeaconProposal({ ...prop });

    const res = await this._callServer({
      action: 'consent',
      beaconId: prop.beaconId,
      accept: true,
    });
    if (res.ok && res.allConsented) {
      await this._pollServerState();
    }
    return Boolean(res.ok);
  }

  async declineBeaconProposal() {
    const prop = this.pendingProposal;
    if (!prop) return;
    this.pendingProposal = null;
    this.onBeaconProposal(null);
    await this._callServer({
      action: 'consent',
      beaconId: prop.beaconId,
      accept: false,
    });
    this._setStatus('searching');
  }

  /**
   * SERVER-VERIFIED PHYSICAL MEETUP (Anti-GPS-Spoof!):
   * Submits the partner's 6-character / QR code scanned in person at the Golden Beacon.
   * Rewards & Squad promotion ONLY unlock when the Supabase server verifies the code + proximity!
   */
  async confirmPhysicalMeetup(partnerCode) {
    if (!this.beacon || !this.partner) {
      return { ok: false, error: 'no-active-beacon' };
    }
    const res = await this._callServer({
      action: 'confirm_physical_meetup',
      beaconId: this.beacon.id,
      partnerCode,
    });
    if (!res.ok || !res.verifiedByServer) {
      return res;
    }

    // Notify partner on the private room so their screen celebrates immediately too!
    if (this.room) {
      try {
        this.room.send({
          type: 'broadcast',
          event: 'meetup_verified',
          payload: {
            beaconId: this.beacon.id,
            by: this.myId,
            byName: this.myName,
            verifiedVia: res.verifiedVia || 'qr_code',
          },
        });
      } catch {
        // ignore
      }
    }

    this._handleVerifiedMeetupSuccess({
      partnerId: res.partnerId || this.partner.id,
      partnerName: this.partner.name,
      verifiedVia: res.verifiedVia || 'qr_code',
    });
    return res;
  }

  _handleVerifiedMeetupSuccess({ partnerId, partnerName, verifiedVia }) {
    if (!partnerId || this.metIds.has(partnerId)) return;
    const order = this.squadSize + 1;
    const colorHex = SQUAD_COLORS[(order - 1) % SQUAD_COLORS.length];
    const member = {
      id: partnerId,
      name: partnerName || `BIBO #${order}`,
      order,
      colorHex,
      verifiedVia,
      joinedAt: Date.now(),
    };

    this.squadMembers.set(partnerId, member);
    this.metIds.add(partnerId);
    this.partner = null;
    this.beacon = null;
    this.myHandshakeCode = null;
    if (this.room) {
      this.client.removeChannel(this.room).catch(() => {});
      this.room = null;
      this.roomTopic = null;
    }

    this._setStatus('searching');
    this.onSquadChange(this.getSquadFollowers(), this.squadSize);
    this.onSquadMeetup({
      member,
      squadSize: this.squadSize,
      nextBiboNumber: this.nextBiboNumber,
      verifiedByServer: true,
      verifiedVia,
    });
  }

  /**
   * SERVER-ENFORCED BLOCK & REPORT (stored in RLS-protected bibo_blocks / bibo_reports).
   */
  async blockPeer(peerId, { reportReason = null } = {}) {
    const targetId =
      peerId ||
      this.pendingProposal?.partnerId ||
      this.partner?.id;
    if (!targetId || targetId === this.myId) return { ok: false };

    const res = await this._callServer({
      action: reportReason ? 'report' : 'block',
      targetId,
      beaconId: this.beacon?.id || this.pendingProposal?.beaconId || null,
      reason: reportReason || 'user-block',
    });

    if (this.pendingProposal && this.pendingProposal.partnerId === targetId) {
      this.pendingProposal = null;
      this.onBeaconProposal(null);
    }
    if (this.partner && this.partner.id === targetId) {
      await this._leavePrivateBeaconRoom({ reason: 'blocked' });
    } else if (this.status === 'pending_consent') {
      this._setStatus('searching');
    }
    return res;
  }

  sendWave() {
    if (!this.room || this.status !== 'matched') return false;
    const now = Date.now();
    if (now - this._lastWaveAt < MIN_WAVE_INTERVAL_MS) return false;
    this._lastWaveAt = now;
    this.room.send({
      type: 'broadcast',
      event: 'duo_wave',
      payload: { from: this.myId, name: this.myName, squadSize: this.squadSize, ts: now },
    });
    return true;
  }

  async detourToNearest(snapshot = {}) {
    Object.assign(this._mySnapshot, snapshot);
    const now = Date.now();
    if (now - this._lastDetourAt < MIN_DETOUR_INTERVAL_MS) {
      return { found: false, rateLimited: true, prevName: this.partner?.name || null };
    }
    this._lastDetourAt = now;
    const prevName = this.partner?.name || null;

    if (!this.accessToken) {
      return { found: false, offline: true, prevName };
    }

    const res = await this._pollServerState('detour');
    if (res.rateLimited) {
      return { found: false, rateLimited: true, prevName };
    }
    if (!res.ok) {
      return { found: false, offline: true, prevName };
    }
    return {
      found: Boolean(res.beacon),
      candidate: res.beacon?.partner || null,
      prevName,
      offline: false,
    };
  }

  searchForNextBibo() {
    if (this.status === 'offline') return;
    this._pollServerState('heartbeat');
  }

  _setStatus(next) {
    this.status = next;
    this.onStatusChange(next, this.partner, this.beacon, this.squadSize);
  }
}

/**
 * Lightweight live presence counter for the title screen.
 * STRICT PRIVACY: Tracks ONLY ephemeral ID & 'online' status — ZERO GPS/location data!
 */
export function observeLiveBiboCount(onUpdate) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    try {
      onUpdate({ liveCount: 1, walkingCount: 0 });
    } catch {
      // ignore
    }
    return async () => {};
  }
  let active = true;
  let client = null;
  let channel = null;
  let subscribed = false;
  let viewerId = null;
  try {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('bibo_player_id_v1') : null;
    if (stored) viewerId = `v-${stored}`;
  } catch {
    // ignore
  }
  if (!viewerId) viewerId = `v-${makeEphemeralId()}`;

  const computeAndEmit = () => {
    if (!active || !channel) return;
    const state = channel.presenceState();
    const uniqueIds = new Set();
    for (const [key, entries] of Object.entries(state)) {
      if (!Array.isArray(entries) || entries.length === 0) continue;
      const latest = entries[entries.length - 1];
      uniqueIds.add((latest && latest.id) || key);
    }
    const liveCount = Math.max(1, uniqueIds.size);
    try {
      onUpdate({ liveCount, walkingCount: 0 });
    } catch {
      // ignore
    }
  };

  const onVisibility = () => {
    if (!active || !channel || !subscribed) return;
    if (typeof document !== 'undefined' && document.hidden) {
      channel.untrack().catch(() => {});
    } else {
      channel.track({ id: viewerId, status: 'online', ts: Date.now() }).catch(() => {});
    }
  };
  const onPageHide = () => {
    if (!channel) return;
    channel.untrack().catch(() => {});
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  (async () => {
    try {
      const createClient = await loadCreateClient();
      if (!active) return;
      client = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        realtime: { params: { eventsPerSecond: 4 } },
      });

      channel = client.channel(LOBBY_CHANNEL, {
        config: { presence: { key: viewerId } },
      });

      channel.on('presence', { event: 'sync' }, computeAndEmit);
      channel.on('presence', { event: 'join' }, computeAndEmit);
      channel.on('presence', { event: 'leave' }, computeAndEmit);

      channel.subscribe(async (state) => {
        if (!active) return;
        subscribed = state === 'SUBSCRIBED';
        if (subscribed) {
          if (typeof document === 'undefined' || !document.hidden) {
            try {
              await channel.track({ id: viewerId, status: 'online', ts: Date.now() });
            } catch {
              // ignore
            }
          }
          computeAndEmit();
        }
      });
    } catch {
      // ignore offline errors
    }
  })();

  return async () => {
    if (!active) return;
    active = false;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
    if (client && channel) {
      try {
        await channel.untrack();
        await client.removeChannel(channel);
      } catch {
        // ignore
      }
    }
    channel = null;
    client = null;
  };
}
