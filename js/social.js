// bibo.run — Offline-Safe Friends, Requests, Chat & Player Card Controller
// Combines instant Supabase Realtime broadcast with Postgres persistence (bibo_sync_social,
// bibo_set_friendship, bibo_send_message, bibo_upsert_player) so friend requests and DMs
// never disappear when a friend is offline.

export function createSocialController(ctx) {
  const {
    supabaseUrl,
    supabaseKey,
    defaultAvatar,
    storageKey,
    map,
    peers,
    getIdentity,
    getMyLngLat,
    getChannel,
    getSupabaseClient,
    getFocusedTarget,
    focusPoint,
    clearPointPin,
    closeShareCard,
    syncFocusVisuals,
    syncPeerMarkers,
    onWalkToPeer,
    getPeerSummary,
    onOpenPeakFromChat,
    closeOtherOverlays,
    showToast,
    haversineM,
    formatDist,
    formatCoords,
    formatTime,
    genId,
    loadJson,
    saveJson,
  } = ctx;

  const social = Object.assign(
    {
      friends: {},      // id -> { id, name, avatarUrl, lng, lat, lastSeen }
      incoming: {},     // id -> { id, name, avatarUrl, ts }
      outgoing: {},     // id -> { id, name, avatarUrl, ts }
      blocked: {},      // id -> true
      messages: {},     // peerId -> [{ id, from, to, text, ts, location? }]
      unreadChat: {},   // peerId -> count
      unreadSpam: {},   // peerId -> count
      lastSyncMs: 0,
    },
    loadJson(storageKey, {})
  );

  let selectedPeerId = null;
  let activeChatPeerId = null;
  let showOtherMsgs = false;
  let panelOpen = false;
  let syncInFlight = null;

  const spamTracker = {
    msgTimes: [],
    strangerPeers: new Map(),
    friendReqTimes: [],
    sentHashes: new Map(),
    receivedHashes: new Map(),
  };

  function persistSocial() {
    saveJson(storageKey, social);
  }

  function isFriend(id) {
    return Boolean(social.friends[id]);
  }

  function getPeerProfile(id) {
    const live = peers.get(id);
    if (live) return live;
    if (social.friends[id]) return social.friends[id];
    if (social.incoming[id]) return social.incoming[id];
    if (social.outgoing[id]) return social.outgoing[id];
    return { id, name: `Walker-${String(id).slice(0, 4).toUpperCase()}`, avatarUrl: defaultAvatar };
  }

  function sanitizeLocationPayload(loc) {
    if (!loc || typeof loc !== 'object') return null;
    const lng = Number(loc.lng);
    const lat = Number(loc.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return null;
    }
    const label = String(loc.label || 'Shared Location').trim().slice(0, 48) || 'Shared Location';
    const kind = loc.kind === 'player' ? 'player' : loc.kind === 'summit' ? 'summit' : 'point';
    const subjectName = loc.subjectName ? String(loc.subjectName).trim().slice(0, 24) : null;
    const out = { lng, lat, label, kind, subjectName };
    if (kind === 'summit') {
      if (Number.isFinite(Number(loc.ele))) out.ele = Math.round(Number(loc.ele));
      if (Number.isFinite(Number(loc.walkDistanceM))) out.walkDistanceM = Math.round(Number(loc.walkDistanceM));
      if (Number.isFinite(Number(loc.walkDurationS))) out.walkDurationS = Math.round(Number(loc.walkDurationS));
      if (loc.isFirstAscent) out.isFirstAscent = true;
    }
    return out;
  }

  function clientSpamScore(text) {
    const clean = text.trim();
    let score = 0;
    const urls = clean.match(/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|xyz|top|ru|tk|me|gg)\b/gi);
    if (urls) score += Math.min(45, urls.length * 25);
    if (/(bit\.ly|tinyurl\.com|t\.co|rb\.gy|shorturl|cutt\.ly|is\.gd)/i.test(clean)) score += 35;
    if (/(free\s*(crypto|money|btc|eth|sol|airdrop|gift)|claim\s*now|guaranteed\s*profit|double\s*your|send\s*(sol|btc|eth)|seed\s*phrase|whatsapp\s*me|t\.me\/|dm\s*me\s*for\s*profit|click\s*here\s*now|limited\s*offer)/i.test(clean)) score += 45;
    if (/(.)\1{6,}/.test(clean)) score += 20;
    if (clean.length >= 20) {
      const letters = (clean.match(/[a-z]/gi) || []).length;
      const uppers = (clean.match(/[A-Z]/g) || []).length;
      if (letters >= 12 && uppers / letters > 0.72) score += 15;
    }
    return Math.min(100, score);
  }

  // Raw PostgREST RPC helper (works before @supabase/supabase-js even loads)
  async function callRpc(name, body) {
    try {
      const res = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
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

  function persistPlayerProfile(lng = null, lat = null) {
    const { myId, myName, currentAvatarUrl } = getIdentity();
    if (!myId) return;
    callRpc('bibo_upsert_player', {
      p_id: myId,
      p_name: myName,
      p_avatar: currentAvatarUrl,
      p_lng: Number.isFinite(lng) ? lng : null,
      p_lat: Number.isFinite(lat) ? lat : null,
    });
  }

  function isAmbientPeer(id) {
    return typeof id === 'string' && id.startsWith('amb-');
  }

  function persistFriendship(peerId, action) {
    if (isAmbientPeer(peerId)) return;
    const { myId, myName, currentAvatarUrl } = getIdentity();
    const p = getPeerProfile(peerId);
    callRpc('bibo_set_friendship', {
      p_from: myId,
      p_from_name: myName,
      p_from_avatar: currentAvatarUrl,
      p_to: peerId,
      p_to_name: p.name,
      p_to_avatar: p.avatarUrl || defaultAvatar,
      p_action: action,
    });
  }

  function persistMessage(peerId, msg) {
    if (isAmbientPeer(peerId)) return;
    const { myId, myName, currentAvatarUrl } = getIdentity();
    const p = getPeerProfile(peerId);
    callRpc('bibo_send_message', {
      p_from: myId,
      p_from_name: myName,
      p_from_avatar: currentAvatarUrl,
      p_to: peerId,
      p_to_name: p.name,
      p_to_avatar: p.avatarUrl || defaultAvatar,
      p_body: msg.text,
      p_client_msg_id: msg.id,
      p_location: msg.location || null,
    });
  }

  function sendSignal(event, payload) {
    if (payload?.to && isAmbientPeer(payload.to)) return;
    const channel = getChannel();
    if (!channel) return;
    try {
      channel.send({ type: 'broadcast', event, payload }).catch(() => {});
    } catch {}
  }

  function recordMessage(peerId, msg) {
    if (!social.messages[peerId]) social.messages[peerId] = [];
    const list = social.messages[peerId];
    if (list.some((m) => m.id === msg.id)) return false;
    list.push(msg);
    list.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
    if (list.length > 80) social.messages[peerId] = list.slice(-80);
    persistSocial();
    return true;
  }

  // Pull missed offline friend requests, acceptances, and DMs from Supabase Postgres
  async function syncFromSupabase() {
    const { myId } = getIdentity();
    if (!myId || syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      try {
        const data = await callRpc('bibo_sync_social', {
          p_player_id: myId,
          p_since: null,
        });
        if (!data || typeof data !== 'object') return;
        let changed = false;
        let newReqCount = 0;
        let newMsgCount = 0;

        const friendships = Array.isArray(data.friendships) ? data.friendships : [];
        for (const f of friendships) {
          const peerId = String(f.peer_id || '');
          if (!peerId || peerId === myId) continue;
          const profile = {
            id: peerId,
            name: String(f.peer_name || 'Walker').slice(0, 24),
            avatarUrl: f.peer_avatar || defaultAvatar,
            lng: Number.isFinite(Number(f.peer_lng)) ? Number(f.peer_lng) : null,
            lat: Number.isFinite(Number(f.peer_lat)) ? Number(f.peer_lat) : null,
            lastSeen: Number(f.updated_ms) || Date.now(),
          };
          if (f.status === 'blocked' && f.from_player_id === myId) {
            social.blocked[peerId] = true;
            delete social.friends[peerId];
            delete social.incoming[peerId];
            delete social.outgoing[peerId];
            changed = true;
          } else if (f.status === 'accepted' && !social.blocked[peerId]) {
            if (!social.friends[peerId]) changed = true;
            social.friends[peerId] = { ...(social.friends[peerId] || {}), ...profile };
            delete social.incoming[peerId];
            delete social.outgoing[peerId];
          } else if (f.status === 'pending' && !social.blocked[peerId] && !social.friends[peerId]) {
            if (f.to_player_id === myId && !social.incoming[peerId]) {
              social.incoming[peerId] = { id: peerId, name: profile.name, avatarUrl: profile.avatarUrl, ts: profile.lastSeen };
              newReqCount += 1;
              changed = true;
            } else if (f.from_player_id === myId && !social.outgoing[peerId]) {
              social.outgoing[peerId] = { id: peerId, name: profile.name, avatarUrl: profile.avatarUrl, ts: profile.lastSeen };
              changed = true;
            }
          }
        }

        const messages = Array.isArray(data.messages) ? data.messages : [];
        const prevSync = Number(social.lastSyncMs || 0);
        for (const m of messages) {
          const fromId = String(m.from || '');
          const toId = String(m.to || '');
          if (!fromId || !toId) continue;
          const peerId = fromId === myId ? toId : fromId;
          if (social.blocked[peerId]) continue;

          if (fromId !== myId && !peers.has(fromId) && !social.friends[fromId]) {
            peers.set(fromId, {
              id: fromId,
              name: String(m.sender_name || 'Walker').slice(0, 24),
              avatarUrl: m.sender_avatar || defaultAvatar,
              lng: NaN,
              lat: NaN,
              ts: Number(m.ts) || Date.now(),
            });
          }

          const msgObj = {
            id: String(m.id),
            from: fromId,
            to: toId,
            text: String(m.text || '').slice(0, 400),
            ts: Number(m.ts) || Date.now(),
          };
          const loc = sanitizeLocationPayload(m.location);
          if (loc) msgObj.location = loc;

          const inserted = recordMessage(peerId, msgObj);
          if (inserted) {
            changed = true;
            if (fromId !== myId && msgObj.ts > prevSync && !(panelOpen && activeChatPeerId === peerId)) {
              const friendMsg = isFriend(peerId) && m.bucket !== 'spam';
              if (friendMsg) social.unreadChat[peerId] = (social.unreadChat[peerId] || 0) + 1;
              else social.unreadSpam[peerId] = (social.unreadSpam[peerId] || 0) + 1;
              newMsgCount += 1;
            }
          }
        }

        if (Number(data.server_ts) > 0) {
          social.lastSyncMs = Number(data.server_ts);
        } else {
          social.lastSyncMs = Date.now();
        }
        persistSocial();

        if (changed) {
          updateBadges();
          syncPeerMarkers();
          if (panelOpen) renderPanel();
          if (newReqCount > 0) {
            showToast(newReqCount === 1 ? '1 new friend request' : `${newReqCount} new friend requests`);
          } else if (newMsgCount > 0) {
            showToast(newMsgCount === 1 ? '1 new message' : `${newMsgCount} new messages`);
          }
        }
      } finally {
        syncInFlight = null;
      }
    })();
    return syncInFlight;
  }

  function sendFriendRequest(targetId) {
    const { myId, myName, currentAvatarUrl } = getIdentity();
    if (!targetId || targetId === myId || isFriend(targetId) || social.blocked[targetId]) return;
    const now = Date.now();
    spamTracker.friendReqTimes = spamTracker.friendReqTimes.filter((t) => now - t < 60000);
    if (spamTracker.friendReqTimes.length >= 6) {
      showToast('Too many friend requests. Slow down.');
      return;
    }
    spamTracker.friendReqTimes.push(now);
    const p = getPeerProfile(targetId);
    social.outgoing[targetId] = { id: targetId, name: p.name, avatarUrl: p.avatarUrl, ts: now };
    persistSocial();
    sendSignal('friend_request', { from: myId, to: targetId, name: myName, avatarUrl: currentAvatarUrl, ts: now });
    persistFriendship(targetId, 'request');
    showToast(`Friend request sent to ${p.name}`);
    updateBadges();
    renderPanel();
    if (selectedPeerId === targetId) openPlayerCard(targetId);
  }

  function acceptFriend(peerId) {
    const { myId, myName, currentAvatarUrl } = getIdentity();
    const p = getPeerProfile(peerId);
    const live = peers.get(peerId);
    delete social.incoming[peerId];
    delete social.outgoing[peerId];
    delete social.blocked[peerId];
    social.friends[peerId] = {
      id: peerId,
      name: p.name,
      avatarUrl: p.avatarUrl || defaultAvatar,
      lng: live?.lng ?? p.lng ?? null,
      lat: live?.lat ?? p.lat ?? null,
      lastSeen: Date.now(),
    };
    if (social.unreadSpam[peerId]) {
      social.unreadChat[peerId] = (social.unreadChat[peerId] || 0) + social.unreadSpam[peerId];
      delete social.unreadSpam[peerId];
    }
    persistSocial();
    sendSignal('friend_accept', { from: myId, to: peerId, name: myName, avatarUrl: currentAvatarUrl, ts: Date.now() });
    persistFriendship(peerId, 'accept');
    syncPeerMarkers();
    updateBadges();
    showToast(`You & ${p.name} are now friends!`);
    renderPanel();
    if (selectedPeerId === peerId) openPlayerCard(peerId);
  }

  function declineRequest(peerId) {
    delete social.incoming[peerId];
    persistSocial();
    persistFriendship(peerId, 'decline');
    updateBadges();
    renderPanel();
    if (selectedPeerId === peerId) closePlayerCard({ resetFocus: true });
  }

  function removeFriend(peerId) {
    delete social.friends[peerId];
    persistSocial();
    persistFriendship(peerId, 'remove');
    syncPeerMarkers();
    updateBadges();
    showToast('Friend removed');
    renderPanel();
    if (selectedPeerId === peerId) closePlayerCard({ resetFocus: true });
  }

  function blockPlayer(peerId) {
    social.blocked[peerId] = true;
    delete social.friends[peerId];
    delete social.incoming[peerId];
    delete social.outgoing[peerId];
    delete social.unreadChat[peerId];
    delete social.unreadSpam[peerId];
    if (activeChatPeerId === peerId) activeChatPeerId = null;
    persistSocial();
    persistFriendship(peerId, 'block');
    syncPeerMarkers();
    updateBadges();
    showToast('Blocked');
    closePlayerCard({ resetFocus: true });
    renderPanel();
  }

  function sendMessageTo(peerId, rawText, opts = {}) {
    const { myId, myName, currentAvatarUrl } = getIdentity();
    const text = String(rawText || '').trim().slice(0, 400);
    if (!text || !peerId || peerId === myId) return false;
    const loc = sanitizeLocationPayload(opts.location);
    const friend = isFriend(peerId);
    const now = Date.now();

    spamTracker.msgTimes = spamTracker.msgTimes.filter((t) => now - t < 60000);
    if (spamTracker.msgTimes.length >= 12) {
      showToast('Slow down — too many messages per minute');
      return false;
    }

    if (!friend) {
      for (const [k, ts] of spamTracker.strangerPeers.entries()) {
        if (now - ts > 600000) spamTracker.strangerPeers.delete(k);
      }
      if (!spamTracker.strangerPeers.has(peerId) && spamTracker.strangerPeers.size >= 5) {
        showToast('Add friends before messaging more people');
        return false;
      }
    }

    const norm = text.toLowerCase();
    let rec = spamTracker.sentHashes.get(norm);
    if (!rec || now - rec.ts > 600000) rec = { peers: new Set(), ts: now };
    if (!loc || !friend) {
      rec.peers.add(peerId);
      spamTracker.sentHashes.set(norm, rec);
      if (rec.peers.size >= 3) {
        showToast('Duplicate blast blocked by anti-spam');
        return false;
      }
    }

    const score = clientSpamScore(text);
    if (score >= 60 && !friend) {
      showToast('Message blocked: flagged as spam');
      return false;
    }

    spamTracker.msgTimes.push(now);
    if (!friend) spamTracker.strangerPeers.set(peerId, now);

    const msg = { id: genId(), from: myId, to: peerId, text, ts: now };
    if (loc) msg.location = loc;
    recordMessage(peerId, msg);
    const payload = { id: msg.id, from: myId, to: peerId, name: myName, avatarUrl: currentAvatarUrl, text, ts: now };
    if (loc) payload.location = loc;
    sendSignal('dm', payload);
    persistMessage(peerId, msg);
    if (panelOpen) renderPanel();
    return true;
  }

  function sendLocationToFriend(peerId, target = getFocusedTarget()) {
    const { myId } = getIdentity();
    if (!peerId || peerId === myId) return false;
    if (!isFriend(peerId)) {
      showToast('Add as friend first to share in-app');
      return false;
    }
    const loc = sanitizeLocationPayload({
      lng: target.lng,
      lat: target.lat,
      label: target.label,
      kind: target.kind,
      subjectName: target.subjectName || null,
    });
    if (!loc) return false;
    const text = `📍 ${loc.label} (${formatCoords(loc.lng, loc.lat)})`;
    const ok = sendMessageTo(peerId, text, { location: loc });
    if (ok) {
      showToast(`Location sent to ${getPeerProfile(peerId).name}!`);
    }
    return ok;
  }

  function sendSummitToFriend(peerId, record) {
    const { myId } = getIdentity();
    if (!peerId || peerId === myId || !record) return false;
    if (!isFriend(peerId)) {
      showToast('Add as friend first to share in-app');
      return false;
    }
    const loc = sanitizeLocationPayload({
      lng: record.lng,
      lat: record.lat,
      label: record.peakName || 'Area Peak',
      kind: 'summit',
      ele: record.ele,
      walkDistanceM: record.walkDistanceM,
      walkDurationS: record.walkDurationS,
      isFirstAscent: Boolean(record.isFirstAscent),
    });
    if (!loc) return false;
    const eleStr = Number.isFinite(loc.ele) ? ` (${Math.round(loc.ele).toLocaleString('en-US')} m)` : '';
    const text = `⛰ Summited ${loc.label}${eleStr}!${loc.isFirstAscent ? ' ★ First Ascent' : ''}`;
    const ok = sendMessageTo(peerId, text, { location: loc });
    if (ok) {
      showToast(`Summit card sent to ${getPeerProfile(peerId).name}!`);
    }
    return ok;
  }

  async function reportPlayer(targetId, reason = 'spam') {
    const { myId } = getIdentity();
    if (!targetId || targetId === myId) return;
    if (!isAmbientPeer(targetId)) {
      try {
        const sb = await getSupabaseClient();
        await sb.from('map_reports').insert({
          reporter_id: myId,
          target_id: targetId,
          reason,
        });
      } catch {}
    }
    blockPlayer(targetId);
    showToast('Reported & blocked');
  }

  // Incoming Realtime Broadcast handlers
  function handleIncomingFriendRequest(payload) {
    const { myId } = getIdentity();
    if (!payload || payload.to !== myId || !payload.from || payload.from === myId) return;
    const fromId = String(payload.from);
    if (social.blocked[fromId] || isFriend(fromId)) return;
    social.incoming[fromId] = {
      id: fromId,
      name: String(payload.name || 'Walker').slice(0, 24),
      avatarUrl: typeof payload.avatarUrl === 'string' ? payload.avatarUrl : defaultAvatar,
      ts: Number(payload.ts) || Date.now(),
    };
    persistSocial();
    updateBadges();
    showToast(`Friend request from ${social.incoming[fromId].name}`);
    if (panelOpen && !activeChatPeerId) renderPanel();
  }

  function handleIncomingFriendAccept(payload) {
    const { myId } = getIdentity();
    if (!payload || payload.to !== myId || !payload.from || payload.from === myId) return;
    const fromId = String(payload.from);
    if (social.blocked[fromId]) return;
    delete social.outgoing[fromId];
    delete social.incoming[fromId];
    const live = peers.get(fromId);
    social.friends[fromId] = {
      id: fromId,
      name: String(payload.name || live?.name || 'Walker').slice(0, 24),
      avatarUrl: typeof payload.avatarUrl === 'string' ? payload.avatarUrl : (live?.avatarUrl || defaultAvatar),
      lng: live?.lng ?? null,
      lat: live?.lat ?? null,
      lastSeen: Date.now(),
    };
    if (social.unreadSpam[fromId]) {
      social.unreadChat[fromId] = (social.unreadChat[fromId] || 0) + social.unreadSpam[fromId];
      delete social.unreadSpam[fromId];
    }
    persistSocial();
    syncPeerMarkers();
    updateBadges();
    showToast(`${social.friends[fromId].name} accepted!`);
    if (panelOpen) renderPanel();
  }

  function handleIncomingDm(payload) {
    const { myId } = getIdentity();
    if (!payload || payload.to !== myId || !payload.from || payload.from === myId) return;
    const fromId = String(payload.from);
    if (social.blocked[fromId]) return;
    const text = String(payload.text || '').trim().slice(0, 400);
    if (!text) return;

    const dupKey = `${fromId}:${text.toLowerCase()}`;
    const prevSeen = spamTracker.receivedHashes.get(dupKey) || 0;
    const now = Date.now();
    if (now - prevSeen < 10000) return;
    spamTracker.receivedHashes.set(dupKey, now);
    const spamScore = clientSpamScore(text);
    if (spamScore >= 60 && !isFriend(fromId)) return;

    if (!peers.has(fromId)) {
      peers.set(fromId, {
        id: fromId,
        name: String(payload.name || 'Walker').slice(0, 24),
        avatarUrl: typeof payload.avatarUrl === 'string' ? payload.avatarUrl : defaultAvatar,
        lng: NaN,
        lat: NaN,
        ts: now,
      });
    }
    const loc = sanitizeLocationPayload(payload.location);
    const msg = {
      id: String(payload.id || genId()),
      from: fromId,
      to: myId,
      text,
      ts: Number(payload.ts) || now,
    };
    if (loc) msg.location = loc;
    const inserted = recordMessage(fromId, msg);
    if (!inserted) return;

    const friendMsg = isFriend(fromId) && spamScore < 30;
    const viewingThisThread = panelOpen && activeChatPeerId === fromId;
    if (!viewingThisThread) {
      if (friendMsg) {
        social.unreadChat[fromId] = (social.unreadChat[fromId] || 0) + 1;
        showToast(`${payload.name || 'Friend'}: ${text.slice(0, 32)}`);
      } else {
        social.unreadSpam[fromId] = (social.unreadSpam[fromId] || 0) + 1;
        showToast(`Message from ${payload.name || 'Walker'}`);
      }
      persistSocial();
    }
    updateBadges();
    if (panelOpen) renderPanel();
  }

  // ---------------- DOM Wiring & Simplified UI ----------------

  const playerCard = document.getElementById('player-card');
  const socialPanel = document.getElementById('social-panel');
  const panelBackBtn = document.getElementById('btn-panel-back');
  const panelTitle = document.getElementById('panel-title');
  const panelBody = document.getElementById('panel-body');
  const chatForm = document.getElementById('chat-form');
  const chatInput = document.getElementById('chat-input');
  const chatSendLocBtn = document.getElementById('chat-send-loc-btn');
  const openSocialBtn = document.getElementById('btn-open-social');

  const badgeCounts = {};
  function setBadge(id, count) {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = badgeCounts[id] ?? 0;
    el.textContent = String(count);
    el.classList.toggle('hidden', count <= 0);
    if (count > 0 && count > prev) {
      el.classList.remove('is-popping');
      void el.offsetWidth;
      el.classList.add('is-popping');
    }
    badgeCounts[id] = count;
  }

  function updateBadges() {
    const reqCount = Object.keys(social.incoming).length;
    const chatCount = Object.values(social.unreadChat).reduce((a, b) => a + b, 0);
    const spamCount = Object.values(social.unreadSpam).reduce((a, b) => a + b, 0);
    setBadge('badge-total', reqCount + chatCount + spamCount);
  }

  function slidePanelBody(direction) {
    if (!panelBody || !direction) return;
    panelBody.classList.remove('t-slide-fwd', 't-slide-back');
    void panelBody.offsetWidth;
    panelBody.classList.add(direction === 'fwd' ? 't-slide-fwd' : 't-slide-back');
  }

  function openPanel() {
    closeOtherOverlays?.('social');
    closeShareCard();
    panelOpen = true;
    if (socialPanel._closeTimer) {
      clearTimeout(socialPanel._closeTimer);
      socialPanel._closeTimer = null;
    }
    socialPanel.inert = false;
    socialPanel.setAttribute('aria-hidden', 'false');
    socialPanel.classList.remove('is-closing');
    void socialPanel.offsetWidth;
    socialPanel.classList.add('is-open');
    renderPanel();
  }

  function closePanel() {
    const wasOpen = socialPanel.classList.contains('is-open');
    panelOpen = false;
    socialPanel.classList.remove('is-open');
    socialPanel.setAttribute('aria-hidden', 'true');
    socialPanel.inert = true;
    openSocialBtn?.classList.remove('active');
    if (socialPanel._closeTimer) clearTimeout(socialPanel._closeTimer);
    if (wasOpen) {
      socialPanel.classList.add('is-closing');
      const closeMs =
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dropdown-close-dur')) || 150;
      socialPanel._closeTimer = setTimeout(() => {
        socialPanel._closeTimer = null;
        socialPanel.classList.remove('is-closing');
      }, closeMs + 20);
    }
  }

  function openThread(peerId) {
    const alreadyOpen = panelOpen;
    closePlayerCard({ resetFocus: true });
    activeChatPeerId = peerId;
    delete social.unreadChat[peerId];
    delete social.unreadSpam[peerId];
    persistSocial();
    updateBadges();
    openPanel();
    if (alreadyOpen) slidePanelBody('fwd');
  }

  function openPlayerCard(peerId) {
    const p = getPeerProfile(peerId);
    closeOtherOverlays?.('player');
    clearPointPin({ resetFocus: false });
    closeShareCard();
    selectedPeerId = peerId;
    ctx.setFocusPeer(peerId);
    syncFocusVisuals();
    if (playerCard._closeTimer) {
      clearTimeout(playerCard._closeTimer);
      playerCard._closeTimer = null;
    }
    playerCard.replaceChildren();

    const head = document.createElement('div');
    head.className = 'row-head';
    const img = document.createElement('img');
    img.className = 'row-avatar';
    img.src = p.avatarUrl || defaultAvatar;
    img.alt = p.name;
    const meta = document.createElement('div');
    meta.className = 'row-meta';
    const name = document.createElement('div');
    name.className = 'row-name';
    name.textContent = p.name;
    const sub = document.createElement('div');
    sub.className = 'row-sub';
    const live = peers.get(peerId);
    const hasCoords = Boolean(live && Number.isFinite(live.lng) && Number.isFinite(live.lat));
    const distText = hasCoords ? formatDist(haversineM(getMyLngLat(), [live.lng, live.lat])) : 'Online';
    sub.textContent = `${isFriend(peerId) ? 'Friend' : 'Nearby'} • ${distText}`;
    meta.append(name, sub);

    const summary = getPeerSummary?.(peerId, live);
    if (summary && summary.summitCount > 0) {
      const chip = document.createElement('div');
      chip.className = 'player-summit-chip';
      const maxStr = summary.highestEle > 0 ? ` · Max ${summary.highestEle.toLocaleString('en-US')} m` : '';
      chip.textContent = `⛰ ${summary.summitCount}${maxStr} · ${summary.rank.title}`;
      meta.appendChild(chip);
    }
    const closeBtn = document.createElement('button');
    closeBtn.className = 'mini-btn';
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => closePlayerCard({ resetFocus: true }));
    head.append(img, meta, closeBtn);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    actions.style.alignItems = 'center';
    const makeBtn = (label, cls, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `mini-btn ${cls || ''}`;
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    };

    if (isFriend(peerId)) {
      actions.append(makeBtn('CHAT', 'primary', () => openThread(peerId)));
      if (hasCoords) {
        actions.append(makeBtn('WALK', 'gold', () => {
          closePlayerCard({ resetFocus: false });
          onWalkToPeer(peerId, live);
        }));
      }
      const rmLink = document.createElement('button');
      rmLink.type = 'button';
      rmLink.className = 'link-btn';
      rmLink.style.marginLeft = 'auto';
      rmLink.textContent = 'Remove';
      rmLink.addEventListener('click', () => removeFriend(peerId));
      actions.append(rmLink);
    } else if (social.incoming[peerId]) {
      actions.append(
        makeBtn('ACCEPT', 'primary', () => acceptFriend(peerId)),
        makeBtn('DECLINE', '', () => declineRequest(peerId))
      );
    } else {
      if (!social.outgoing[peerId]) {
        actions.append(makeBtn('+ ADD FRIEND', 'primary', () => sendFriendRequest(peerId)));
      } else {
        const sent = makeBtn('SENT', '', () => {});
        sent.disabled = true;
        actions.append(sent);
      }
      actions.append(makeBtn('CHAT', 'gold', () => openThread(peerId)));
      const blkLink = document.createElement('button');
      blkLink.type = 'button';
      blkLink.className = 'link-btn';
      blkLink.style.marginLeft = 'auto';
      blkLink.textContent = 'Block';
      blkLink.addEventListener('click', () => blockPlayer(peerId));
      actions.append(blkLink);
    }

    playerCard.append(head, actions);
    playerCard.inert = false;
    playerCard.setAttribute('aria-hidden', 'false');
    playerCard.classList.remove('is-closing');
    void playerCard.offsetWidth;
    playerCard.classList.add('is-open');
  }

  function makeEmpty(text) {
    const div = document.createElement('div');
    div.className = 'empty-note';
    div.textContent = text;
    return div;
  }

  function renderThreadView(peerId) {
    const { myId, myName } = getIdentity();
    const p = getPeerProfile(peerId);
    const friend = isFriend(peerId);
    if (panelBackBtn) panelBackBtn.classList.remove('hidden');
    panelTitle.textContent = p.name;
    chatForm.classList.remove('hidden');
    if (chatSendLocBtn) {
      chatSendLocBtn.classList.toggle('hidden', !friend);
      if (friend) {
        const target = getFocusedTarget();
        chatSendLocBtn.title = target.kind === 'point'
          ? `Send pinned point (${target.label})`
          : `Send ${target.title}`;
      }
    }
    chatInput.placeholder = `Message ${p.name}...`;

    const ctxBar = document.createElement('div');
    ctxBar.className = 'row-actions';
    ctxBar.style.alignItems = 'center';
    if (!friend) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'mini-btn primary';
      addBtn.textContent = social.incoming[peerId]
        ? 'ACCEPT FRIEND'
        : social.outgoing[peerId]
          ? 'SENT'
          : '+ ADD FRIEND';
      addBtn.disabled = Boolean(social.outgoing[peerId] && !social.incoming[peerId]);
      addBtn.addEventListener('click', () => {
        if (social.incoming[peerId]) acceptFriend(peerId);
        else sendFriendRequest(peerId);
      });
      const blkLink = document.createElement('button');
      blkLink.type = 'button';
      blkLink.className = 'link-btn';
      blkLink.style.marginLeft = 'auto';
      blkLink.textContent = 'Block';
      blkLink.addEventListener('click', () => {
        activeChatPeerId = null;
        blockPlayer(peerId);
      });
      ctxBar.append(addBtn, blkLink);
    } else {
      const live = peers.get(peerId);
      const status = document.createElement('span');
      status.className = 'row-sub';
      status.textContent = live ? '● Online' : 'Offline';
      ctxBar.appendChild(status);
      if (live && Number.isFinite(live.lng) && Number.isFinite(live.lat)) {
        const walkBtn = document.createElement('button');
        walkBtn.type = 'button';
        walkBtn.className = 'mini-btn gold';
        walkBtn.textContent = 'WALK';
        walkBtn.addEventListener('click', () => {
          closePanel();
          onWalkToPeer(peerId, live);
        });
        ctxBar.appendChild(walkBtn);
      }
      const rmLink = document.createElement('button');
      rmLink.type = 'button';
      rmLink.className = 'link-btn';
      rmLink.style.marginLeft = 'auto';
      rmLink.textContent = 'Remove friend';
      rmLink.addEventListener('click', () => {
        activeChatPeerId = null;
        removeFriend(peerId);
      });
      ctxBar.appendChild(rmLink);
    }
    panelBody.appendChild(ctxBar);

    const list = document.createElement('div');
    list.className = 'chat-list';
    const msgs = social.messages[peerId] || [];
    if (!msgs.length) {
      list.appendChild(makeEmpty('Say hello!'));
    } else {
      for (const m of msgs) {
        const b = document.createElement('div');
        b.className = `msg-bubble ${m.from === myId ? 'me' : 'them'}`;
        const loc = m.location ? sanitizeLocationPayload(m.location) : null;
        if (loc && loc.kind === 'summit') {
          const sumCard = document.createElement('div');
          sumCard.className = 'msg-loc-card msg-summit-card';
          const tag = document.createElement('div');
          tag.className = 'msg-summit-tag';
          const eleTxt = Number.isFinite(loc.ele) ? ` · ${loc.ele.toLocaleString('en-US')} m` : '';
          tag.textContent = loc.isFirstAscent ? `★ FIRST ASCENT${eleTxt}` : `⛰ SUMMITTED${eleTxt}`;
          const lt = document.createElement('div');
          lt.className = 'msg-loc-title';
          lt.textContent = loc.label;
          const lc = document.createElement('div');
          lc.className = 'msg-loc-coords';
          lc.textContent = formatCoords(loc.lng, loc.lat);
          const viewBtn = document.createElement('button');
          viewBtn.type = 'button';
          viewBtn.className = 'mini-btn primary';
          viewBtn.textContent = 'VIEW PEAK & LOG';
          viewBtn.addEventListener('click', () => {
            closePanel();
            if (onOpenPeakFromChat) {
              onOpenPeakFromChat({ lng: loc.lng, lat: loc.lat, name: loc.label, ele: loc.ele || 0 });
            } else {
              const senderName = m.from === myId ? myName : p.name;
              focusPoint(loc.lng, loc.lat, { label: loc.label, sharedBy: senderName, fly: true });
            }
          });
          sumCard.append(tag, lt, lc, viewBtn);
          b.appendChild(sumCard);
        } else if (loc) {
          const locCard = document.createElement('div');
          locCard.className = 'msg-loc-card';
          const lt = document.createElement('div');
          lt.className = 'msg-loc-title';
          lt.textContent = `📍 ${loc.label}`;
          const lc = document.createElement('div');
          lc.className = 'msg-loc-coords';
          lc.textContent = formatCoords(loc.lng, loc.lat);
          const viewBtn = document.createElement('button');
          viewBtn.type = 'button';
          viewBtn.className = 'mini-btn primary';
          viewBtn.textContent = 'VIEW ON MAP';
          viewBtn.addEventListener('click', () => {
            closePanel();
            const senderName = m.from === myId ? myName : p.name;
            focusPoint(loc.lng, loc.lat, { label: loc.label, sharedBy: senderName, fly: true });
          });
          locCard.append(lt, lc, viewBtn);
          b.appendChild(locCard);
        } else {
          b.textContent = m.text;
        }
        const t = document.createElement('span');
        t.className = 'msg-time';
        t.textContent = formatTime(m.ts);
        b.appendChild(t);
        list.appendChild(b);
      }
    }
    panelBody.appendChild(list);
    panelBody.scrollTop = panelBody.scrollHeight;
  }

  function renderPanel() {
    const { myId } = getIdentity();
    openSocialBtn?.classList.toggle('active', panelOpen);
    panelBody.replaceChildren();
    chatForm.classList.add('hidden');

    if (activeChatPeerId) {
      renderThreadView(activeChatPeerId);
      return;
    }

    if (panelBackBtn) panelBackBtn.classList.add('hidden');
    panelTitle.textContent = 'Friends';

    const incoming = Object.values(social.incoming);
    const friendIds = Object.keys(social.friends);
    const nearby = Array.from(peers.values()).filter(
      (p) => !isFriend(p.id) && !social.blocked[p.id] && !social.incoming[p.id]
    );
    const otherMsgIds = Object.keys(social.messages).filter(
      (id) => !isFriend(id) && !social.blocked[id] && (social.messages[id] || []).length > 0
    );

    if (!incoming.length && !friendIds.length && !nearby.length && !otherMsgIds.length) {
      panelBody.appendChild(makeEmpty('No friends or nearby walkers yet. Tap any pin on the map to connect.'));
      return;
    }

    if (incoming.length) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = `Requests (${incoming.length})`;
      panelBody.appendChild(lbl);
      for (const r of incoming) {
        const card = document.createElement('div');
        card.className = 'row-card';
        const head = document.createElement('div');
        head.className = 'row-head';
        const img = document.createElement('img');
        img.className = 'row-avatar';
        img.src = r.avatarUrl || defaultAvatar;
        img.alt = r.name;
        const meta = document.createElement('div');
        meta.className = 'row-meta';
        const n = document.createElement('div');
        n.className = 'row-name';
        n.textContent = r.name;
        const s = document.createElement('div');
        s.className = 'row-sub';
        s.textContent = 'Friend request';
        meta.append(n, s);
        const acc = document.createElement('button');
        acc.type = 'button';
        acc.className = 'mini-btn primary';
        acc.textContent = '✓';
        acc.title = 'Accept';
        acc.addEventListener('click', () => acceptFriend(r.id));
        const dec = document.createElement('button');
        dec.type = 'button';
        dec.className = 'mini-btn';
        dec.textContent = '✕';
        dec.title = 'Decline';
        dec.addEventListener('click', () => declineRequest(r.id));
        head.append(img, meta, acc, dec);
        card.appendChild(head);
        panelBody.appendChild(card);
      }
    }

    if (friendIds.length) {
      if (incoming.length) {
        const lbl = document.createElement('div');
        lbl.className = 'section-label';
        lbl.textContent = 'Friends';
        panelBody.appendChild(lbl);
      }
      for (const id of friendIds) {
        const f = getPeerProfile(id);
        const live = peers.get(id);
        const msgs = social.messages[id] || [];
        const last = msgs[msgs.length - 1];
        const unread = social.unreadChat[id] || 0;

        const card = document.createElement('div');
        card.className = 'row-card clickable';
        card.addEventListener('click', () => openThread(id));
        const head = document.createElement('div');
        head.className = 'row-head';
        const img = document.createElement('img');
        img.className = 'row-avatar';
        img.src = f.avatarUrl || defaultAvatar;
        img.alt = f.name;
        const meta = document.createElement('div');
        meta.className = 'row-meta';
        const n = document.createElement('div');
        n.className = 'row-name';
        const fSum = getPeerSummary?.(id, live);
        n.textContent = fSum && fSum.summitCount > 0 ? `${f.name} · ⛰ ${fSum.summitCount}` : f.name;
        const s = document.createElement('div');
        s.className = 'row-sub';
        s.textContent = last
          ? `${last.from === myId ? 'You: ' : ''}${last.text.slice(0, 32)}`
          : live
            ? '● Online · Tap to chat'
            : 'Tap to chat';
        meta.append(n, s);
        head.append(img, meta);
        if (unread > 0) {
          const b = document.createElement('span');
          b.className = 'badge';
          b.textContent = String(unread);
          head.appendChild(b);
        }
        if (live && Number.isFinite(live.lng) && Number.isFinite(live.lat)) {
          const locBtn = document.createElement('button');
          locBtn.type = 'button';
          locBtn.className = 'mini-btn gold';
          locBtn.textContent = '📍';
          locBtn.title = `Locate ${f.name}`;
          locBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            map.flyTo({ center: [live.lng, live.lat], zoom: 16, speed: 1.5 });
            openPlayerCard(id);
            closePanel();
          });
          head.appendChild(locBtn);
        }
        card.appendChild(head);
        panelBody.appendChild(card);
      }
    }

    if (nearby.length) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Nearby';
      panelBody.appendChild(lbl);
      for (const p of nearby) {
        const card = document.createElement('div');
        card.className = 'row-card clickable';
        card.addEventListener('click', () => {
          if (Number.isFinite(p.lng) && Number.isFinite(p.lat)) {
            map.flyTo({ center: [p.lng, p.lat], zoom: 16, speed: 1.5 });
          }
          openPlayerCard(p.id);
          closePanel();
        });
        const head = document.createElement('div');
        head.className = 'row-head';
        const img = document.createElement('img');
        img.className = 'row-avatar';
        img.src = p.avatarUrl || defaultAvatar;
        img.alt = p.name;
        const meta = document.createElement('div');
        meta.className = 'row-meta';
        const n = document.createElement('div');
        n.className = 'row-name';
        n.textContent = p.name;
        const s = document.createElement('div');
        s.className = 'row-sub';
        s.textContent = Number.isFinite(p.lng) && Number.isFinite(p.lat)
          ? formatDist(haversineM(getMyLngLat(), [p.lng, p.lat]))
          : 'Online';
        meta.append(n, s);
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'mini-btn primary';
        addBtn.textContent = social.outgoing[p.id] ? 'SENT' : '+ ADD';
        addBtn.disabled = Boolean(social.outgoing[p.id]);
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          sendFriendRequest(p.id);
        });
        head.append(img, meta, addBtn);
        card.appendChild(head);
        panelBody.appendChild(card);
      }
    }

    if (otherMsgIds.length) {
      const unreadOther = otherMsgIds.reduce((sum, id) => sum + (social.unreadSpam[id] || 0), 0);
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'other-toggle';
      const left = document.createElement('span');
      left.textContent = `Other messages (${otherMsgIds.length})`;
      const right = document.createElement('span');
      right.textContent = showOtherMsgs ? '▲' : unreadOther > 0 ? `${unreadOther} new ▼` : '▼';
      toggleBtn.append(left, right);
      toggleBtn.addEventListener('click', () => {
        showOtherMsgs = !showOtherMsgs;
        renderPanel();
      });
      panelBody.appendChild(toggleBtn);

      if (showOtherMsgs) {
        for (const id of otherMsgIds) {
          const p = getPeerProfile(id);
          const msgs = social.messages[id] || [];
          const last = msgs[msgs.length - 1];
          const unread = social.unreadSpam[id] || 0;
          const card = document.createElement('div');
          card.className = 'row-card clickable';
          card.addEventListener('click', () => openThread(id));
          const head = document.createElement('div');
          head.className = 'row-head';
          const img = document.createElement('img');
          img.className = 'row-avatar';
          img.src = p.avatarUrl || defaultAvatar;
          img.alt = p.name;
          const meta = document.createElement('div');
          meta.className = 'row-meta';
          const n = document.createElement('div');
          n.className = 'row-name';
          n.textContent = p.name;
          const s = document.createElement('div');
          s.className = 'row-sub';
          s.textContent = last ? `${last.from === myId ? 'You: ' : ''}${last.text.slice(0, 32)}` : '';
          meta.append(n, s);
          head.append(img, meta);
          if (unread > 0) {
            const b = document.createElement('span');
            b.className = 'badge';
            b.textContent = String(unread);
            head.appendChild(b);
          }
          card.appendChild(head);
          panelBody.appendChild(card);
        }
      }
    }
  }

  // Event listeners
  openSocialBtn?.addEventListener('click', () => {
    if (panelOpen) {
      closePanel();
    } else {
      activeChatPeerId = null;
      openPanel();
      syncFromSupabase();
    }
  });
  panelBackBtn?.addEventListener('click', () => {
    activeChatPeerId = null;
    renderPanel();
    slidePanelBody('back');
  });
  document.getElementById('btn-close-panel')?.addEventListener('click', closePanel);

  chatForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!activeChatPeerId) return;
    const text = chatInput.value.trim();
    if (!text) return;
    chatInput.value = '';
    sendMessageTo(activeChatPeerId, text);
  });

  chatSendLocBtn?.addEventListener('click', () => {
    if (!activeChatPeerId) return;
    sendLocationToFriend(activeChatPeerId, getFocusedTarget());
  });

  return {
    social,
    persistSocial,
    persistPlayerProfile,
    syncFromSupabase,
    isFriend,
    getPeerProfile,
    sendLocationToFriend,
    sendSummitToFriend,
    reportPlayer,
    handleIncomingFriendRequest,
    handleIncomingFriendAccept,
    handleIncomingDm,
    openPanel,
    closePanel,
    openThread,
    openPlayerCard,
    renderPanel,
    updateBadges,
    isPanelOpen: () => panelOpen,
    getSelectedPeerId: () => selectedPeerId,
    clearSelectedPeerId: () => { selectedPeerId = null; },
    isViewingThread: () => Boolean(activeChatPeerId),
  };
}
