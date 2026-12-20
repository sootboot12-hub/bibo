// bibo.run — Main Application Controller
// Connects Sensors, OSRM Pedestrian Routing, Obstacle Detouring,
// 2.5D Paper-Bibo AR Overlay, Live Duo Matchmaking, and HUD.

import {
  angleDeltaDeg,
  bearingDeg,
  buildDemoTrail,
  decodeTrailFromHash,
  densifyRoute,
  distanceToPolyline,
  encodeTrailToHash,
  fetchDetourRoute,
  fetchWalkingRoute,
  formatDistance,
  getTurnCue,
  haversineDistance,
  latLngToLocalENU,
  offsetLatLng,
  searchPlace,
  SOLO_CHAPTERS,
} from './geo.js?v=57';
import { SensorController } from './sensors.js?v=71';
import { ARRenderer } from './ar-renderer.js?v=71';
import { OpticalFlowStabilizer } from './optical-flow.js?v=22';
import { GroundPlaneVIO } from './visual-slam.js?v=5';
import { createFrameProfiler } from './frame-profile.js?v=1';
import { WeaponThrowAnimator } from './weapon-throw.js?v=1';
import { playPosterCrumpleDrop, preloadPosterCrumple } from './poster-crumple.js?v=2';
import { YoloObstacleDetector, YOLO_MODELS } from './yolo-detector.js?v=71';
import { DuoMatchmaker, SQUAD_COLORS, observeLiveBiboCount } from './duo-match.js?v=62';
import {
  drawHandshakeQrCanvas,
  formatHandshakeCode,
  parseHandshakePayload,
  scanBiboQrFromVideo,
} from './qr-handshake.js?v=58';
import {
  addProgress,
  countClaimable,
  DAILY_PASSPORT_TASKS,
  evaluateDailyPassport,
  getAnimatedSpriteSet,
  getNanoBananaSprite,
  loadMarketArtwork,
  loadProfile,
  upsertRunHistory,
} from './wardrobe.js?v=60';
import {
  playBeaconChord,
  playBiboBonk,
  playBlinkPoof,
  playBossAlert,
  playBossDefeat,
  playBreadcrumbChime,
  playCreaturePop,
  playLaserZap,
  playMascotBoop,
  playMonsterHit,
  playPaperCrumpleDrop,
  playPetSqueak,
  playRerouteChime,
  playShieldClang,
  playVictoryFanfare,
  playWeaponThrow,
  unlockAudio,
} from './sound.js?v=42';
import {
  captureCompressedSnapshot,
  downloadSnapshot,
  uploadOptInSnapshot,
} from './snapshot.js?v=58';
import {
  discoverEgg,
  hasClaimedBeaconToday,
  initGlobalEasterEggs,
  launchBiboParade,
  markBeaconClaimedToday,
  openSecretFieldTape,
} from './easter-eggs.js?v=49';

const COLLECT_RADIUS_METERS = 11; // Geofence radius to collect an orb/waypoint
const OFF_ROUTE_THRESHOLD_METERS = 35; // Auto-reroute distance in walking-route mode
const AUTO_REROUTE_COOLDOWN_MS = 12000;
const ACTIVE_TRAIL_STORAGE_KEY = 'bibo_active_trail_v1';
const ACTIVE_TRAIL_TTL_MS = 2 * 60 * 60 * 1000; // Preserve unfinished solo trail for 2 hours
const YOLO_PREF_STORAGE_KEY = 'bibo_yolo_enabled_v1';
const YOLO_MODEL_STORAGE_KEY = 'bibo_yolo_model_v1';

const BIBO_HIT_LINES = [
  "I'M GETTING FUCKED!",
  'SHOOT, YOU PUSSY!',
  "MY DICK'S IN ORBIT!",
  'FUCK! MY GOOD BALL!',
  'WRONG FUCKING ORBS!',
  'MY ASS HAS A HITBOX?!',
  'HARDER! ...I MEAN OW!',
  'DID I JUST MOAN?!',
  "THAT'S MY WIFE'S JOB!",
  'MY SAFEWORD IS SHOOT!',
];
const BIBO_HIT_BY_CREATURE = {
  wasp: 'IT STUNG MY DICK!',
  crow: 'IT PECKED MY PECKER!',
  cloud: 'THUNDERCLAPPED MY ASS!',
  moth: 'IT ATE MY THONG!',
  beetle: 'SIR NUTCRACKER!',
  gargoyle: 'ONE EYE. BOTH NUTS!',
  lantern: 'MY ASS IS HAUNTED!',
  wyvern: 'MY PUBES ARE ON FIRE!',
};

// These labels are checked every render tick, including in WebXR.
function setHudText(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

function isMobileDevice() {
  if (navigator.userAgentData && navigator.userAgentData.mobile === true) {
    return true;
  }
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) {
    return true;
  }
  if (window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches) {
    return true;
  }
  return false;
}

class TrailApp {
  constructor() {
    this.dom = this._grabDOM();

    this.sensors = new SensorController(this.dom.video, (_s, meta) => this._onSensorUpdate(meta));
    this.ar = new ARRenderer(this.dom.canvas);
    this._skySaves = 0;
    this._skyCombo = 0;
    this._lastSkySaveAt = 0;
    let lastHitLine = null;
    this.ar.onBiboBonked = ({ creatureId, sx, sy }) => {
      this._skyCombo = 0;
      playBiboBonk();
      const special = BIBO_HIT_BY_CREATURE[creatureId];
      const lines = BIBO_HIT_LINES.filter((line) => line !== lastHitLine);
      lastHitLine = special && special !== lastHitLine && Math.random() < 1 / 3
        ? special
        : lines[Math.floor(Math.random() * lines.length)];
      this._spawnHudBubble(sx, sy - 44, lastHitLine, true, { inset: 144, durationMs: 1600 });
    };
    this.ar.onBossSpawned = ({ name, maxHp }) => {
      playBossAlert();
      this.showToast(`👑 ${name.toUpperCase()} BOSS (${maxHp} HP) — HIT WHEN SHIELD DROPS!`);
    };
    this.ar.onPartnerFound = (partner) => {
      playBreadcrumbChime();
      const targetNum = partner?.targetNumber || this.duo.nextBiboNumber;
      this.showToast(`Bibo spotted Bibo #${targetNum} (${partner?.name || 'Explorer'}) ahead!`);
    };
    this.opticalFlow = new OpticalFlowStabilizer(64, 48);
    this.vio = new GroundPlaneVIO(160, 120);
    const options = new URLSearchParams(window.location.search);
    this._loadKlt = options.get('tracking') !== 'js';
    this._profileFrame = options.get('profile') === '1' && this.dom.perfStatsBar
      ? createFrameProfiler(this.dom.perfStatsBar)
      : null;
    this.weapons = new WeaponThrowAnimator(this.dom.hudFxLayer);
    let savedYoloModel = 'v10n-fp32';
    try {
      const storedModel = localStorage.getItem(YOLO_MODEL_STORAGE_KEY);
      if (storedModel && YOLO_MODELS.some((m) => m.id === storedModel)) {
        savedYoloModel = storedModel;
      }
    } catch {
      // ignore storage errors
    }
    this.yolo = new YoloObstacleDetector(this.dom.yoloCanvas, savedYoloModel);
    this.yolo.onResult = ({ count }) => {
      if (!this.yolo.enabled || this.yolo.loading) return;
      this._setYoloButtonState(
        'active',
        count > 0 ? `YOLO · ${count}` : 'YOLO ON'
      );
    };
    this.yolo.onError = (message) => {
      if (!this.yolo.enabled) return;
      this.showToast(`YOLO error: ${String(message).slice(0, 72)}`);
    };
    this._yoloWanted = false;
    this._switchingYoloModelId = null;
    this._lastPerfUiAt = 0;
    try {
      this._yoloWanted = localStorage.getItem(YOLO_PREF_STORAGE_KEY) === '1';
    } catch {
      this._yoloWanted = false;
    }
    this._lastYoloAlertText = '';
    this._lastYoloAlertStatus = 'clear';
    this.duo = new DuoMatchmaker({
      onStatusChange: (status, partner, beacon) => this._onDuoStatus(status, partner, beacon),
      onBeaconProposal: (proposal) => this._onBeaconProposal(proposal),
      onMatched: (match) => this._onDuoMatched(match),
      onPartnerState: (partner, beacon) => this._onDuoPartnerState(partner, beacon),
      onPartnerWave: (wave) => this._onDuoPartnerWave(wave),
      onPartnerLeft: (name, info) => this._onDuoPartnerLeft(name, info),
      onSquadChange: () => this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.beacon),
      onSquadMeetup: ({ member, squadSize, nextBiboNumber }) => {
        if (!this.duoMeetupCelebrated) {
          this._playSquadJoinCelebration(member, squadSize, nextBiboNumber);
        }
      },
    });
    this.demoSquadFollowers = [];
    this.duoMeetupCelebrated = false;
    this.duoRouteTarget = null;
    this._lastDuoRouteAt = 0;
    this.xrSupported = false;
    this._notifiedGroundLock = false;

    // Pre-check WebXR support so Start AR stays inside the user gesture
    this.ar.isWebXRSupported().then((ok) => {
      this.xrSupported = ok;
    });

    // Trail & game state
    this.plannerMode = 'route'; // 'route' (auto walking route) | 'custom' (multi-checkpoint trail)
    this.rawCheckpoints = []; // User-selected destination or custom checkpoints
    this.waypoints = []; // Densified AR breadcrumbs
    this.activeIndex = 0; // Next uncollected waypoint index
    this._collectedOrbOffset = 0; // Preserved orb count across mid-trail reroutes
    this.obstacles = []; // User-flagged blocked spots
    this.isRouting = false;
    this._routeVersion = 0; // Cancels stale in-flight routes if cleared/changed mid-fetch
    this.lastAutoRerouteAt = 0;
    this._offRouteStreak = 0;
    this._lastOffRouteCheckAt = 0;
    this._pendingRouteRetry = null;
    this._routeRetryTimer = null;
    this.victoryShown = false;
    this.isAutoStarterQuest = false;
    this.reanchoredStarterToGps = false;
    this.realignedStarterToHeading = false;
    this._starterOrigin = null;
    this._starterHeading = null;
    this.questStartSteps = 0;
    this._lastDisplayedSteps = -1;
    this._syncedSteps = 0;
    const chapter = Number(options.get('chapter'));
    this._launchChapter = Number.isInteger(chapter) && chapter >= 1 && chapter <= SOLO_CHAPTERS.length;
    this._soloChapterIdx = this._launchChapter ? chapter - 1 : loadProfile().stats.quests || 0;
    this._activeChapterName =
      SOLO_CHAPTERS[this._soloChapterIdx % SOLO_CHAPTERS.length].name;
    this._orbStreak = 0;
    this._lastOrbAt = 0;
    this._stepMilestones = [25, 50, 100, 200, 350, 500, 750, 1000, 1500, 2000];
    this._nextStepMilestoneIdx = 0;

    this._lastFrameTime = performance.now();
    this._toastTimer = null;
    this._arBoopCount = 0;
    this._stopLiveBiboCounter = null;
    this._lastLiveBiboCount = 1;
    this._titleAnimStarted = false;
    this._titleAnimStartTs = performance.now();
    this._titleEquipped = loadProfile().equipped;
    this._uploadingSnapshot = false;
    this._runSession = null;
    this._runTimerId = null;
    this._isCrumpling = false;
    this._crumpleStepFn = null;

    this._bindEvents();
    this._bindTitleEasterEggs();
    this._startTitleLiveBiboCount();
    initGlobalEasterEggs({
      page: 'home',
      isMegaChonk: () => Boolean(this.ar && this.ar.easterState.megaChonk),
      onMegaChonkToggle: () => {
        const next = this.ar.setMegaChonkMode(!this.ar.easterState.megaChonk);
        this.showToast(next ? 'MEGA CHONK AR MODE ON!' : 'Bibo back to regular chonk!');
        return next;
      },
    });
    this._initPcNotice();
    this._refreshMarketBadge();
    this._syncTitleScreenBibo();
    preloadPosterCrumple();
    this._checkSharedTrailHash();
    this._startLoop();

    // Refresh equipped gear, pet & title screen Bibo if player returns from Market
    window.addEventListener('pageshow', () => {
      this.ar.applyWardrobe(loadProfile().equipped);
      this._refreshMarketBadge();
      this._syncTitleScreenBibo();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        this.ar.applyWardrobe(loadProfile().equipped);
        this._refreshMarketBadge();
        this._syncTitleScreenBibo();
      }
    });
  }

  _grabDOM() {
    const $ = (id) => document.getElementById(id);
    return {
      stage: $('ar-stage'),
      video: $('camera-video'),
      canvas: $('ar-canvas'),
      yoloCanvas: $('yolo-canvas'),
      splash: $('splash-screen'),
      posterSheet: $('poster-sheet'),
      posterFoldOverlay: $('poster-fold-overlay'),
      posterCrumpleCanvas: $('poster-crumple-canvas'),
      mascotFxLayer: $('mascot-fx-layer'),
      boopCounter: $('boop-counter'),
      liveBiboPill: $('live-bibo-pill'),
      liveBiboCount: $('live-bibo-count'),
      liveBiboLabel: $('live-bibo-label'),
      xrOverlay: $('xr-overlay'),
      topHud: $('top-hud'),
      btnHudToggle: $('btn-hud-toggle'),
      bottomDock: $('bottom-dock'),
      destModal: $('dest-modal'),
      stepPill: $('step-pill'),
      stepCount: $('step-count'),
      orbPill: $('orb-pill'),
      orbCount: $('orb-count'),
      savesPill: $('saves-pill'),
      savesCount: $('saves-count'),
      btnYoloRadar: $('btn-yolo-radar'),
      yoloRadarLabel: $('yolo-radar-label'),
      yoloAlertPill: $('yolo-alert-pill'),
      perfStatsBar: $('perf-stats-bar'),
      perfTrack: $('perf-track'),
      perfFps: $('perf-fps'),
      perfCpu: $('perf-cpu'),
      perfRamKey: $('perf-ram-key'),
      perfRam: $('perf-ram'),
      perfInferWrap: $('perf-infer-wrap'),
      perfMs: $('perf-ms'),
      yoloModelBar: $('yolo-model-bar'),
      questPill: $('quest-pill'),
      duoPill: $('duo-pill'),
      duoText: $('duo-text'),
      cueIcon: $('cue-icon'),
      cueTitle: $('cue-title'),
      nextDist: $('next-dist'),
      progressFill: $('progress-fill'),
      offscreenCue: $('offscreen-cue'),
      toast: $('toast'),
      hudFxLayer: $('hud-fx-layer'),
      btnLaunchLive: $('btn-launch-live'),
      btnOpenRoute: $('btn-open-route'),
      btnCloseDest: $('btn-close-dest'),
      searchForm: $('search-form'),
      searchInput: $('search-input'),
      searchResults: $('search-results'),
      btnDemoTrail: $('btn-demo-trail'),
      btnClearTrail: $('btn-clear-trail'),
      btnShareTrail: $('btn-share-trail'),
      btnSnapPostcard: $('btn-snap-postcard'),
      btnObstacle: $('btn-obstacle'),
      victoryModal: $('victory-modal'),
      victoryArt: $('victory-art'),
      victoryStamp: $('victory-stamp'),
      victoryTitle: $('victory-title'),
      victorySummary: $('victory-summary'),
      victoryOrbs: $('victory-orbs'),
      victorySteps: $('victory-steps'),
      btnVictoryNew: $('btn-victory-new'),
      btnVictoryClose: $('btn-victory-close'),
      marketBadge: $('market-badge'),
      pcMobileNotice: $('pc-mobile-notice'),
      btnCopyMobileLink: $('btn-copy-mobile-link'),
      topoSummitBeacon: $('topo-summit-beacon'),
      splashFieldTag: $('splash-field-tag'),
      splashVersionLine: $('splash-version-line'),
      heroTrailMark: $('hero-trail-mark'),
      secretBluePeek: $('secret-blue-peek'),
      secretBlueCanvas: $('secret-blue-canvas'),
      beaconConsentCard: $('beacon-consent-card'),
      beaconConsentDist: $('beacon-consent-dist'),
      beaconConsentTitle: $('beacon-consent-title'),
      beaconConsentNote: $('beacon-consent-note'),
      btnBeaconAccept: $('btn-beacon-accept'),
      btnBeaconDecline: $('btn-beacon-decline'),
      btnBeaconBlock: $('btn-beacon-block'),
      safetyModal: $('safety-modal'),
      safetyBeaconName: $('safety-beacon-name'),
      safetyStatusText: $('safety-status-text'),
      safetyExpiryText: $('safety-expiry-text'),
      btnCloseSafety: $('btn-close-safety'),
      btnSafetyWave: $('btn-safety-wave'),
      btnSafetyBlock: $('btn-safety-block'),
      btnSafetyReport: $('btn-safety-report'),
      qrHandshakeBox: $('qr-handshake-box'),
      qrHandshakeCanvas: $('qr-handshake-canvas'),
      qrHandshakeCode: $('qr-handshake-code'),
      qrVerifyForm: $('qr-verify-form'),
      qrCodeInput: $('qr-code-input'),
      btnScanQr: $('btn-scan-qr'),
    };
  }

  _startTitleLiveBiboCount() {
    if (!this.dom.liveBiboPill || !this.dom.liveBiboCount) return;
    this._stopLiveBiboCounter = observeLiveBiboCount(({ liveCount, walkingCount }) => {
      if (!this.dom.liveBiboCount) return;
      const changed = liveCount !== this._lastLiveBiboCount;
      this._lastLiveBiboCount = liveCount;
      this.dom.liveBiboCount.textContent = liveCount.toLocaleString();
      if (this.dom.liveBiboLabel) {
        this.dom.liveBiboLabel.textContent = liveCount === 1 ? 'BIBO LIVE' : 'BIBOS LIVE';
      }
      this.dom.liveBiboPill.title =
        walkingCount > 0
          ? `${liveCount} online right now (${walkingCount} out walking)`
          : `${liveCount} online on bibo.run right now`;
      if (changed) {
        this._popPill(this.dom.liveBiboPill);
      }
    });
  }

  _initPcNotice() {
    const notice = this.dom.pcMobileNotice;
    if (!notice || isMobileDevice()) return;
    notice.classList.remove('hidden');

    const copyBtn = this.dom.btnCopyMobileLink;
    if (!copyBtn) return;
    let resetTimer = null;
    copyBtn.addEventListener('click', async () => {
      const shareUrl =
        window.location.protocol.startsWith('http') ? window.location.origin + window.location.pathname : 'https://bibo.run';
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(shareUrl);
          copied = true;
        }
      } catch {
        copied = false;
      }
      if (!copied) {
        const tmp = document.createElement('textarea');
        tmp.value = shareUrl;
        tmp.setAttribute('readonly', '');
        tmp.style.position = 'fixed';
        tmp.style.opacity = '0';
        document.body.appendChild(tmp);
        tmp.select();
        try {
          copied = document.execCommand('copy');
        } catch {
          copied = false;
        }
        tmp.remove();
      }
      copyBtn.textContent = copied ? 'COPIED!' : 'BIBO.RUN';
      copyBtn.classList.toggle('copied', copied);
      if (copied) {
        addProgress({ shares: 1 });
        this._refreshMarketBadge();
      }
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        copyBtn.textContent = 'COPY LINK';
        copyBtn.classList.remove('copied');
      }, 1800);
    });
  }

  _refreshMarketBadge() {
    if (!this.dom.marketBadge) return;
    const n = countClaimable(loadProfile());
    this.dom.marketBadge.textContent = String(n);
    this.dom.marketBadge.classList.toggle('hidden', n <= 0);
  }

  _bindEvents() {
    // Launch AR Game (progressive WebXR Ground-Lock on Android Chrome, else Camera + Optical Flow)
    this._bindMascotBoops();
    this.dom.btnLaunchLive.addEventListener('click', async () => {
      if (this._launchingRun) return;
      this._launchingRun = true;
      unlockAudio();
      void preloadPosterCrumple();
      const label = this.dom.btnLaunchLive.querySelector('.cta-label');
      if (label) label.textContent = 'FINDING…';
      this.dom.btnLaunchLive.disabled = true;

      // Restore an unfinished trail from the last 2 hours if available; otherwise spawn a fresh one straight ahead!
      this.sensors.setMode('live');
      if (this.rawCheckpoints.length === 0) {
        const restored = !this._launchChapter && this._restoreSavedTrailIfNear();
        if (!restored) {
          this.spawnDemoTrail({ auto: true, silent: true });
        }
      }

      // Always try native WebXR 6DoF FIRST synchronously inside user tap so ARCore pins Bibo to real floor!
      let xrStarted = false;
      if (this.xrSupported) {
        xrStarted = await this.ar.startWebXR(this.dom.xrOverlay, () => this._onWebXREnd());
      }

      if (xrStarted) {
        this._yoloWanted = false;
        this.vio.reset();
        document.documentElement.classList.add('xr-active');
        document.body.classList.add('xr-active');
        this._notifiedGroundLock = false;
        this.sensors.startLiveSensors({ skipCamera: true });
      } else {
        // Boot live camera & sensors right BEHIND the poster so the real world is already live when we crumple!
        const res = await this.sensors.startLiveSensors();
        if (res.camera) {
          this.dom.video.classList.add('active');
          this.vio.reset();
          if (this.dom.video.readyState < 2) {
            await new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                resolve();
              };
              this.dom.video.addEventListener('loadeddata', finish, { once: true });
              setTimeout(finish, 320);
            });
          }
          if (this._yoloWanted && !this.yolo.enabled && !this.yolo.loading) {
            setTimeout(() => {
              if (this.sensors.cameraActive && !this.ar.isXRActive && this._yoloWanted) {
                this._enableYoloRadar({ silent: true });
              }
            }, 1300);
          }
        }
      }

      document.body.classList.add('bibo-ar-running');

      // Crumple the first-page Missing Poster into a garbage paper ball & drop it right over the live game!
      // Defer heavy Supabase/telemetry startup until after the paper ball drops so the crumple runs at locked 60fps.
      await this._crumplePosterAndRevealGame();
      this._startLiveRunServices();
      this._beginRunTelemetry();
      this._launchingRun = false;
    });

    // Tap Duo/Squad/Solo pill: open Golden Beacon Safety/Wave Sheet when matched, else Solo Passport!
    this.dom.duoPill.addEventListener('click', () => {
      unlockAudio();
      if (this.duo.status === 'matched' && this.duo.partner) {
        this._openSafetyModal();
      } else if (this.duo.squadSize > 1) {
        this.duo.sendWave();
        playMascotBoop(2);
        this._popPill(this.dom.duoPill);
        this.showToast(`Squad ×${this.duo.squadSize} waved! Looking for Bibo #${this.duo.nextBiboNumber}…`);
      } else {
        playMascotBoop(2);
        this.ar.triggerBuddyCelebrate();
        this._popPill(this.dom.duoPill);
        const p = loadProfile();
        const d = p.daily;
        const done = d.stamps.length;
        const total = DAILY_PASSPORT_TASKS.length;
        this.showToast(
          `SOLO PASSPORT (${done}/${total}) · ${d.steps}/50 steps · ${d.orbs}/6 orbs · Golden Beacon radar ON!`
        );
      }
    });

    // Golden Beacon Mutual Consent Card buttons
    if (this.dom.btnBeaconAccept) {
      this.dom.btnBeaconAccept.addEventListener('click', async () => {
        unlockAudio();
        playBreadcrumbChime();
        await this.duo.acceptBeaconProposal();
      });
    }
    if (this.dom.btnBeaconDecline) {
      this.dom.btnBeaconDecline.addEventListener('click', () => {
        unlockAudio();
        this.duo.declineBeaconProposal('declined');
        this.showToast('Skipped Golden Beacon — staying on your trail!');
      });
    }
    if (this.dom.btnBeaconBlock) {
      this.dom.btnBeaconBlock.addEventListener('click', async () => {
        unlockAudio();
        await this.duo.blockPeer(null, { reportReason: 'blocked-from-invite' });
        this.showToast('Explorer blocked — you will not be matched with them again.');
      });
    }

    // Active Golden Beacon Safety / Wave / Block / Report Sheet
    if (this.dom.btnCloseSafety) {
      this.dom.btnCloseSafety.addEventListener('click', () => {
        this.dom.safetyModal.classList.add('hidden');
      });
    }
    if (this.dom.safetyModal) {
      this.dom.safetyModal.addEventListener('click', (e) => {
        if (e.target === this.dom.safetyModal) this.dom.safetyModal.classList.add('hidden');
      });
    }
    if (this.dom.btnSafetyWave) {
      this.dom.btnSafetyWave.addEventListener('click', () => {
        unlockAudio();
        const sent = this.duo.sendWave();
        playMascotBoop(2);
        this.dom.safetyModal.classList.add('hidden');
        this.showToast(
          sent
            ? `Waved at ${this.duo.partner?.name || 'Explorer'}!`
            : 'Wait a moment before waving again!'
        );
      });
    }
    if (this.dom.btnSafetyBlock) {
      this.dom.btnSafetyBlock.addEventListener('click', async () => {
        unlockAudio();
        this.dom.safetyModal.classList.add('hidden');
        await this.duo.blockPeer(null);
        this.showToast('Explorer blocked & meetup ended safely.');
      });
    }
    if (this.dom.btnSafetyReport) {
      this.dom.btnSafetyReport.addEventListener('click', async () => {
        unlockAudio();
        this.dom.safetyModal.classList.add('hidden');
        await this.duo.blockPeer(null, { reportReason: 'user-safety-report' });
        this.showToast('Report logged on server & explorer permanently blocked.');
      });
    }

    // Physical In-Person QR / 6-Char Handshake Verification (anti-GPS-spoof!)
    if (this.dom.qrVerifyForm) {
      this.dom.qrVerifyForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        unlockAudio();
        const parsed = parseHandshakePayload(this.dom.qrCodeInput.value);
        if (!parsed) {
          this.showToast('Enter a valid 6-character code (e.g. B7K-4M9).');
          return;
        }
        const res = await this.duo.confirmPhysicalMeetup(parsed);
        if (res.ok && res.verifiedByServer) {
          this.dom.qrCodeInput.value = '';
          this.dom.safetyModal.classList.add('hidden');
        } else if (res.error === 'invalid-code') {
          this.showToast('Code did not match — check your teammate’s Bibo screen!');
        } else if (res.error === 'not-at-beacon') {
          this.showToast('Walk closer to the Golden Beacon first to confirm meetup!');
        } else {
          this.showToast('Could not verify meetup right now — check signal & try again.');
        }
      });
    }

    if (this.dom.btnScanQr) {
      this.dom.btnScanQr.addEventListener('click', async () => {
        unlockAudio();
        this.dom.safetyModal.classList.add('hidden');
        this.showToast('Point your camera at your teammate’s Bibo QR code…');
        const scan = await scanBiboQrFromVideo(this.dom.video, { timeoutMs: 12000 });
        if (scan.ok && scan.code) {
          const res = await this.duo.confirmPhysicalMeetup(scan.code);
          if (!res.ok) {
            this.showToast('QR scanned, but server could not verify meetup — try manual code.');
            this._openSafetyModal();
          }
        } else if (scan.unsupported) {
          this.showToast('Camera QR scan unsupported here — type the 6-char code instead!');
          this._openSafetyModal();
        } else {
          this.showToast('No Bibo QR detected — enter the 6-char code manually.');
          this._openSafetyModal();
        }
      });
    }

    // Destination sheet open / close
    this.dom.btnOpenRoute.addEventListener('click', () => this.setDestModalOpen(true));
    this.dom.btnCloseDest.addEventListener('click', () => this.setDestModalOpen(false));
    this.dom.destModal.addEventListener('click', (e) => {
      if (e.target === this.dom.destModal) this.setDestModalOpen(false);
    });

    // Place search (also intercepts secret lore coordinates!)
    this.dom.searchForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = this.dom.searchInput.value.trim();
      if (!q) return;
      if (this._trySecretSearchCode(q)) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.dom.searchResults.innerHTML =
          '<div class="search-result-item">Offline mode — tap Quick Quest below for an instant offline Bibo trail!</div>';
        this.dom.searchResults.classList.remove('hidden');
        return;
      }
      this.dom.searchResults.innerHTML = '<div class="search-result-item">Searching…</div>';
      this.dom.searchResults.classList.remove('hidden');
      try {
        const results = await searchPlace(q, this.sensors.position);
        if (results.length === 0) {
          this.dom.searchResults.innerHTML = '<div class="search-result-item">No places found.</div>';
          return;
        }
        this.dom.searchResults.innerHTML = '';
        results.forEach((item) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'search-result-item';
          btn.textContent = item.name;
          btn.addEventListener('click', () => {
            this.dom.searchResults.classList.add('hidden');
            this.dom.searchInput.value = item.shortName;
            this.setDestModalOpen(false);
            this._setDestination({ lat: item.lat, lng: item.lng, label: item.shortName });
          });
          this.dom.searchResults.appendChild(btn);
        });
      } catch {
        this.dom.searchResults.innerHTML = '<div class="search-result-item">Search failed (offline?)</div>';
      }
    });

    // Destination sheet action buttons
    this.dom.btnDemoTrail.addEventListener('click', () => {
      if (this.waypoints.length > 0 && this.plannerMode === 'custom') {
        this._soloChapterIdx += 1;
      }
      this.spawnDemoTrail();
      this.setDestModalOpen(false);
    });

    this.dom.btnClearTrail.addEventListener('click', () => {
      this.clearTrail();
      this.setDestModalOpen(false);
    });

    // Automatically retry failed routes & reconnect Duo when connectivity returns; update HUD on offline
    window.addEventListener('online', () => {
      this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.beacon);
      this._retryPendingRoute({ immediate: true });
      if (document.body.classList.contains('bibo-ar-running') && this.duo.status === 'offline') {
        this._startLiveRunServices();
      }
    });
    window.addEventListener('offline', () => {
      this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.beacon);
    });

    this.dom.btnShareTrail.addEventListener('click', async () => {
      if (this.rawCheckpoints.length === 0) {
        this.showToast('Create a trail first to share it!');
        return;
      }
      const hash = encodeTrailToHash(this.plannerMode, this.rawCheckpoints);
      const url = `${window.location.origin}${window.location.pathname}${hash}`;
      window.history.replaceState(null, '', hash);
      let shared = false;
      if (navigator.share) {
        try {
          await navigator.share({
            title: 'bibo.run — Walk this Bibo trail!',
            text: 'Follow Bibo with me on this outdoor AR trail!',
            url,
          });
          shared = true;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      if (!shared) {
        try {
          await navigator.clipboard.writeText(url);
          shared = true;
        } catch {
          shared = false;
        }
      }
      if (shared) {
        const beforeClaimable = countClaimable(loadProfile());
        addProgress({ shares: 1 });
        this._refreshMarketBadge();
        const afterClaimable = countClaimable(loadProfile());
        this.showToast(
          afterClaimable > beforeClaimable
            ? 'Trail shared! Unlocked Trail Courier Bibo in Market!'
            : 'Trail link shared!'
        );
      } else {
        this.showToast('Trail link saved to URL bar — copy & share!');
      }
    });

    // Top HUD collapse/expand toggle & top action buttons
    if (this.dom.btnHudToggle && this.dom.topHud) {
      this.dom.btnHudToggle.addEventListener('click', () => {
        const compact = this.dom.topHud.classList.toggle('hud-compact');
        this.dom.btnHudToggle.setAttribute('aria-expanded', compact ? 'false' : 'true');
        this.dom.btnHudToggle.setAttribute('aria-label', compact ? 'Expand HUD' : 'Collapse HUD');
      });
    }
    if (this.dom.btnYoloRadar) {
      this.dom.btnYoloRadar.addEventListener('click', () => this._toggleYoloRadar());
    }
    if (this.dom.yoloModelBar) {
      this.dom.yoloModelBar.addEventListener('click', (e) => {
        const chip = e.target.closest('.yolo-model-chip[data-model]');
        if (!chip) return;
        const modelId = chip.getAttribute('data-model');
        if (modelId) {
          this._switchYoloModel(modelId);
        }
      });
    }
    if (this.dom.btnSnapPostcard) {
      this.dom.btnSnapPostcard.addEventListener('click', () => this._snapAndShareInRun());
    }
    this.dom.btnObstacle.addEventListener('click', () => this.detourToNearestBibo());

    // Victory modal buttons
    this.dom.btnVictoryNew.addEventListener('click', () => {
      this.dom.victoryModal.classList.add('hidden');
      this.duoMeetupCelebrated = false;
      this.ar.clearDuoMeetup();
      if (this.duo.status !== 'offline') {
        this.duo.searchForNextBibo();
      }
      if (this.duo.status === 'matched' && this.duo.beacon) {
        this._routeToGoldenBeacon(this.duo.beacon, { force: true });
      } else {
        this.spawnDemoTrail();
      }
    });
    this.dom.btnVictoryClose.addEventListener('click', () => {
      this.dom.victoryModal.classList.add('hidden');
      this.ar.clearDuoMeetup();
    });

    // Instant tap-to-shoot on pointerdown (works in BOTH WebXR dom-overlay & Standard Camera Mode!),
    // plus desktop drag-to-look when hardware sensors aren't available.
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let downX = 0;
    let downY = 0;
    let downAt = 0;
    let movedDist = 0;
    let shotHandledOnDown = false;
    const isInteractiveUiTarget = (el) =>
      Boolean(
        el &&
          typeof el.closest === 'function' &&
          el.closest(
            'button, a, input, textarea, select, label, #top-hud, #splash-screen, .modal-backdrop, .beacon-consent-card, .paper-card, .snap-fab'
          )
      );

    const onStagePointerDown = (e) => {
      if (!this.dom.splash.classList.contains('hidden')) return;
      if (isInteractiveUiTarget(e.target)) return;

      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      downX = e.clientX;
      downY = e.clientY;
      downAt = performance.now();
      movedDist = 0;
      shotHandledOnDown = false;

      // Fire immediately on finger touch if a flying sky creature is under the tap (0ms trigger lag!)
      if (this._tryShootSkyCreature(e.clientX, e.clientY)) {
        shotHandledOnDown = true;
      }
    };

    document.addEventListener('pointerdown', onStagePointerDown);
    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      movedDist += Math.hypot(dx, dy);
      // Only allow drag-to-look on desktop/simulator without real device sensors (never spin the real AR trail!)
      if (this.sensors.mode === 'sim' || (!this.sensors.hasOrientation && !this.ar.isXRActive)) {
        this.sensors.adjustHeadingByDrag(-dx * 0.35, dy * 0.2);
      }
    });
    window.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      if (shotHandledOnDown) return;
      const tapElapsed = performance.now() - downAt;
      const netDist = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (
        movedDist < 24 &&
        netDist < 24 &&
        tapElapsed < 420 &&
        this.dom.splash.classList.contains('hidden')
      ) {
        this._handleArStageTap(e.clientX, e.clientY);
      }
    });
  }

  _drawTitleBiboToCanvas(
    canvas,
    { cheer = false, t = 0, isHero = false, phaseOffset = 0, equipped = null } = {}
  ) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const eq = equipped || this._titleEquipped || loadProfile().equipped;
    const skinId = eq.skin || 'skin-blaze';
    const animSet = getAnimatedSpriteSet(skinId);
    const lt = t + phaseOffset;

    // Choreographed smooth Paper-Mario behavior cycle on Hero Bibo:
    // 0..2.8s cheerful trot (walk) -> 2.8..5.4s friendly wave (idle) -> 5.4..6.6s happy hop (cheer)!
    let state = cheer ? 'cheer' : 'idle';
    if (!cheer && isHero) {
      const cycle = lt % 6.6;
      if (cycle < 2.8) state = 'walk';
      else if (cycle < 5.4) state = 'idle';
      else state = 'cheer';
    }

    let spr = getNanoBananaSprite(skinId);
    if (animSet) {
      const pick = (arr, rate) => {
        if (!Array.isArray(arr) || !arr.length) return animSet.wait || spr;
        return arr[Math.floor(lt * rate) % arr.length];
      };
      if (state === 'cheer') {
        spr = pick(animSet.cheer, 4.8);
      } else if (state === 'walk') {
        const walkRate = animSet.walk && animSet.walk.length > 2 ? 6.5 : 3.4;
        spr = pick(animSet.walk, walkRate);
      } else {
        spr = pick(animSet.idle || [animSet.wait], 2.4);
      }
    }
    if (!spr) return;

    const hatSpr =
      eq.headgear && eq.headgear !== 'hat-none'
        ? getNanoBananaSprite(eq.headgear)
        : null;

    // Smooth 60fps spring physics (grounded at Bibo's feet!)
    let hopY = 0;
    let squish = 0;
    let tilt = 0;
    let swayX = 0;
    if (state === 'cheer') {
      const p = Math.abs(Math.sin(lt * 7.2));
      hopY = p * (h * 0.11);
      squish = (0.5 - p) * 0.12;
      tilt = Math.sin(lt * 7.2) * 0.085;
    } else if (state === 'walk') {
      const stride = lt * 6.8;
      const bounce = Math.abs(Math.sin(stride));
      hopY = bounce * (h * 0.065);
      squish = (0.5 - bounce) * 0.095;
      tilt = Math.sin(stride) * 0.075;
      swayX = Math.sin(stride * 0.5) * (w * 0.03);
    } else {
      // Silky alive idle breathing + curious gentle rock
      const breath = Math.sin(lt * 3.6);
      hopY = Math.abs(Math.sin(lt * 1.8)) * (h * 0.025);
      squish = breath * 0.048;
      tilt = Math.sin(lt * 2.4) * 0.05;
    }

    const petId = isHero && eq.pet && eq.pet !== 'pet-none' ? eq.pet : null;
    const hasPet = Boolean(petId);
    const baseY = h * (isHero ? 0.91 : 0.96);
    const centerX = w * (hasPet ? 0.44 : 0.5) + swayX;

    // Soft sunlit ground shadow under Bibo's boots on the Hero badge
    if (isHero) {
      const shadowScale = Math.max(0.62, 1 - hopY / (h * 0.24));
      ctx.fillStyle = 'rgba(20, 25, 20, 0.14)';
      ctx.beginPath();
      ctx.ellipse(centerX, baseY, w * 0.26 * shadowScale, h * 0.045 * shadowScale, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    const topHeadroom = hatSpr ? 0.22 : 0.12;
    const bodySize = h * (isHero ? (hasPet ? 0.72 : 0.78) : 1 - topHeadroom - 0.04);

    // Draw Bibo anchored cleanly at the feet for bouncy Nintendo squash & stretch!
    ctx.save();
    ctx.translate(centerX, baseY - hopY);
    ctx.rotate(tilt);
    ctx.scale(1 + squish, 1 - squish);
    ctx.drawImage(spr, -bodySize / 2, -bodySize, bodySize, bodySize);

    // Animated Hat perched on Bibo's head with lively spring lag!
    if (hatSpr) {
      const hatW = bodySize * 0.56;
      const hatH = bodySize * 0.46;
      const isBeanie = eq.headgear === 'hat-beanie';
      const hatBounce = Math.sin(lt * (isBeanie ? 14 : 5.2) - 0.4) * (bodySize * 0.015);
      const hatTilt = Math.sin(lt * (isBeanie ? 14 : 4.2) - 0.5) * (isBeanie ? 0.12 : 0.07);
      const hatTopY =
        eq.headgear === 'hat-kitsune'
          ? -bodySize - hatH * 0.12
          : -bodySize - hatH * 0.34;
      ctx.save();
      ctx.translate(0, hatTopY + hatH * 0.5 + hatBounce);
      ctx.rotate(hatTilt);
      ctx.drawImage(hatSpr, -hatW / 2, -hatH / 2, hatW, hatH);
      ctx.restore();
    }
    ctx.restore();

    // If player equipped a Following Pet, let it hop smoothly beside Hero Bibo!
    if (hasPet) {
      const petAnim = getAnimatedSpriteSet(petId);
      let petSpr = getNanoBananaSprite(petId);
      if (petAnim) {
        const pick = (arr, rate) => arr[Math.floor((lt + 0.35) * rate) % arr.length];
        petSpr =
          state === 'cheer'
            ? pick(petAnim.cheer, 4.8)
            : state === 'walk'
              ? pick(petAnim.walk, petAnim.walk.length > 2 ? 6.5 : 3.2)
              : pick(petAnim.idle, 2.5);
      }
      if (petSpr) {
        const isOrb = petId === 'pet-wisp';
        const petBounce = isOrb
          ? h * 0.06 + Math.sin(lt * 4.6) * (h * 0.04)
          : Math.abs(Math.sin(lt * 5.6 + 0.8)) * (h * 0.065);
        const petSquish = Math.sin(lt * 5.6 + 0.8) * 0.05;
        const px = w * 0.79;
        const pSize = h * 0.34;

        ctx.fillStyle = 'rgba(20, 25, 20, 0.12)';
        ctx.beginPath();
        ctx.ellipse(px, baseY, pSize * 0.36, h * 0.03, 0, 0, Math.PI * 2);
        ctx.fill();

        ctx.save();
        ctx.translate(px, baseY - petBounce);
        ctx.rotate(Math.sin(lt * 4.8) * 0.08);
        ctx.scale(1 + petSquish, 1 - petSquish);
        ctx.drawImage(petSpr, -pSize / 2, -pSize, pSize, pSize);
        ctx.restore();
      }
    }

    // Floating hand-inked sunlit sparkles during cheerful hops!
    if (isHero && state === 'cheer') {
      const drawStar = (sx, sy, r, color) => {
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(lt * 3);
        ctx.fillStyle = color;
        ctx.strokeStyle = '#141914';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        for (let i = 0; i < 4; i++) {
          const a = (i * Math.PI) / 2;
          ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
          ctx.lineTo(Math.cos(a + Math.PI / 4) * (r * 0.38), Math.sin(a + Math.PI / 4) * (r * 0.38));
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      };
      const pulse = 0.78 + Math.sin(lt * 10) * 0.22;
      drawStar(w * 0.16, h * 0.2 + Math.sin(lt * 6) * 5, 11 * pulse, '#f4b400');
      drawStar(w * 0.85, h * 0.24 + Math.cos(lt * 6.5) * 5, 9 * pulse, '#ff4d1a');
    }
  }

  _syncTitleScreenBibo() {
    this._titleEquipped = loadProfile().equipped;
    loadMarketArtwork().then(() => {
      this._titleEquipped = loadProfile().equipped;
      if (!this._titleAnimStarted) {
        this._titleAnimStarted = true;
        this._titleAnimStartTs = performance.now();
        this._tickTitleBiboAnim(this._titleAnimStartTs);
      }
    });
  }

  _tickTitleBiboAnim(now) {
    const splashVisible =
      this.dom.splash &&
      !this._isCrumpling &&
      !this.dom.splash.classList.contains('hidden') &&
      !this.dom.splash.classList.contains('is-crumpling') &&
      !document.hidden;
    if (splashVisible) {
      const t = (now - this._titleAnimStartTs) / 1000;
      const heroCanvas = document.getElementById('hero-bibo-canvas');
      if (heroCanvas) {
        const heroCheer = Boolean(heroCanvas._cheerUntil && now < heroCanvas._cheerUntil);
        this._drawTitleBiboToCanvas(heroCanvas, {
          cheer: heroCheer,
          t,
          isHero: true,
          equipped: this._titleEquipped,
        });
      }
      const peekCanvases = document.querySelectorAll('.mascot-peek:not(#secret-blue-peek) .mascot-art');
      peekCanvases.forEach((c, idx) => {
        const isCheering = Boolean(c._cheerUntil && now < c._cheerUntil);
        this._drawTitleBiboToCanvas(c, {
          cheer: isCheering,
          t,
          isHero: false,
          phaseOffset: idx * 1.4,
          equipped: this._titleEquipped,
        });
      });
    }
    requestAnimationFrame((ts) => this._tickTitleBiboAnim(ts));
  }

  _drawSecretBlueBibo(canvas) {
    if (!canvas || canvas.dataset.drawn === '1') return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const cellW = Math.floor(img.naturalWidth / 2);
      const cellH = Math.floor(img.naturalHeight / 2);
      const tmp = document.createElement('canvas');
      tmp.width = cellW;
      tmp.height = cellH;
      const tctx = tmp.getContext('2d', { willReadFrequently: true });
      // Bottom-left quadrant = waving Blue Bibo!
      tctx.drawImage(img, 0, cellH, cellW, cellH, 0, 0, cellW, cellH);
      const id = tctx.getImageData(0, 0, cellW, cellH);
      const d = id.data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const rbMax = r > b ? r : b;
        const greenExcess = g - rbMax;
        if (greenExcess > 55 && g > 110) {
          d[i + 3] = 0;
        } else if (greenExcess > 18 && g > 75) {
          const t = (greenExcess - 18) / 37;
          d[i + 3] = Math.round(255 * (1 - t));
          d[i + 1] = Math.min(g, rbMax + 6);
        }
      }
      tctx.putImageData(id, 0, 0);
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(tmp, 8, 8, canvas.width - 16, canvas.height - 16);
      canvas.dataset.drawn = '1';
    };
    img.src = './assets/art/bibo-partner-sprites.jpg';
  }

  _spawnTitleBubble(x, y, text, mega = false) {
    if (!this.dom.mascotFxLayer) return;
    const bx = Math.max(82, Math.min(window.innerWidth - 82, x));
    const by = Math.max(76, Math.min(window.innerHeight - 90, y));
    const bubble = document.createElement('div');
    bubble.className = `boop-bubble${mega ? ' mega' : ''}`;
    bubble.style.left = `${bx}px`;
    bubble.style.top = `${by}px`;
    bubble.textContent = text;
    this.dom.mascotFxLayer.appendChild(bubble);
    setTimeout(() => bubble.remove(), 1100);
  }

  _spawnTitleConfetti(x, y, count = 16) {
    if (!this.dom.mascotFxLayer) return;
    const colors = ['#ff4d1a', '#f4b400', '#f4eee2', '#1f6e43', '#2155cd'];
    for (let i = 0; i < count; i++) {
      const piece = document.createElement('div');
      piece.className = 'boop-confetti';
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const dist = 65 + Math.random() * 95;
      piece.style.left = `${x}px`;
      piece.style.top = `${y}px`;
      piece.style.background = colors[i % colors.length];
      piece.style.setProperty('--dx', `${Math.round(Math.cos(angle) * dist)}px`);
      piece.style.setProperty('--dy', `${Math.round(Math.sin(angle) * dist)}px`);
      piece.style.setProperty('--rot', `${Math.round((Math.random() - 0.5) * 540)}deg`);
      this.dom.mascotFxLayer.appendChild(piece);
      setTimeout(() => piece.remove(), 880);
    }
  }

  _bindTitleEasterEggs() {
    // 1) Hero Bibo Badge 5-tap -> Golden Beacon Overdrive + Secret Blue Bibo Cameo!
    if (this.dom.heroTrailMark) {
      let heroTaps = 0;
      let heroReset = null;
      const heroQuips = ['HEY!', 'READY TO WALK?', "THAT'S MY SCARF!", 'ONE MORE…', 'GOLDEN OVERDRIVE!!'];
      this.dom.heroTrailMark.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        unlockAudio();
        heroTaps += 1;
        clearTimeout(heroReset);
        heroReset = setTimeout(() => {
          heroTaps = 0;
        }, 2200);

        playMascotBoop(heroTaps);
        this.dom.heroTrailMark.classList.remove('hero-hop');
        void this.dom.heroTrailMark.offsetWidth;
        this.dom.heroTrailMark.classList.add('hero-hop');

        const heroCanvas = document.getElementById('hero-bibo-canvas');
        if (heroCanvas) {
          heroCanvas._cheerUntil = performance.now() + 950;
        }

        const rect = this.dom.heroTrailMark.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const idx = Math.min(heroQuips.length - 1, heroTaps - 1);
        this._spawnTitleBubble(cx, cy - 28, heroQuips[idx], heroTaps >= 5);
        this._spawnTitleConfetti(cx, cy, heroTaps >= 5 ? 26 : 8);

        if (heroTaps >= 5) {
          heroTaps = 0;
          this.dom.splash.classList.add('golden-overdrive');
          if (this.dom.secretBluePeek && this.dom.secretBlueCanvas) {
            this._drawSecretBlueBibo(this.dom.secretBlueCanvas);
            this.dom.secretBluePeek.classList.remove('hidden', 'active');
            void this.dom.secretBluePeek.offsetWidth;
            this.dom.secretBluePeek.classList.add('active');
            setTimeout(() => {
              this._spawnTitleBubble(window.innerWidth * 0.5, window.innerHeight - 135, 'BLUE BIBO: YOU FOUND ME!!', true);
            }, 650);
            setTimeout(() => {
              this.dom.secretBluePeek.classList.add('hidden');
              this.dom.secretBluePeek.classList.remove('active');
            }, 5700);
          }
          discoverEgg('hero-overdrive', {
            message: 'GOLDEN BEACON OVERDRIVE! Blue Bibo waved from the bay!',
          });
        }
      });
    }

    // Clicking the secret Blue Bibo while it's peeking gives an extra High Five!
    if (this.dom.secretBluePeek) {
      this.dom.secretBluePeek.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockAudio();
        playVictoryFanfare();
        this._spawnTitleBubble(e.clientX, e.clientY - 24, 'HIGH FIVE!! 💙', true);
        this._spawnTitleConfetti(e.clientX, e.clientY, 24);
      });
    }

    // 2) Pulsing Summit Beacon on the Topo Map -> Golden Shockwave + 1 Bonus Orb per day!
    if (this.dom.topoSummitBeacon) {
      this.dom.topoSummitBeacon.addEventListener('click', (e) => {
        e.stopPropagation();
        unlockAudio();
        playBeaconChord();

        const wave = document.createElement('div');
        wave.className = 'summit-shockwave';
        wave.style.left = `${e.clientX}px`;
        wave.style.top = `${e.clientY}px`;
        document.body.appendChild(wave);
        setTimeout(() => wave.remove(), 900);

        this._spawnTitleConfetti(e.clientX, e.clientY, 20);

        if (!hasClaimedBeaconToday()) {
          markBeaconClaimedToday();
          addProgress({ orbs: 1, countOrbsTowardDaily: false });
          this._refreshMarketBadge();
          this._spawnTitleBubble(e.clientX, e.clientY + 18, 'BEACON +1 ORB!!', true);
          discoverEgg('summit-beacon', {
            message: 'Summit Beacon Signal locked! +1 bonus Orb added to your Market!',
            playSound: false,
          });
        } else {
          this._spawnTitleBubble(e.clientX, e.clientY + 18, 'BEACON 1/6 ACTIVE!', false);
          discoverEgg('summit-beacon', {
            message: 'Summit Beacon Signal humming across the bay! (Daily orb already claimed)',
            playSound: false,
          });
        }
      });
    }

    // 3) Top-left BIBO.RUN tag 5-tap -> Mobile-friendly Bibo Parade trigger!
    if (this.dom.splashFieldTag) {
      let tagTaps = 0;
      let tagTimer = null;
      this.dom.splashFieldTag.addEventListener('click', (e) => {
        unlockAudio();
        tagTaps += 1;
        clearTimeout(tagTimer);
        tagTimer = setTimeout(() => {
          tagTaps = 0;
        }, 1600);
        this._popPill(this.dom.splashFieldTag);
        playMascotBoop(tagTaps);
        if (tagTaps >= 5) {
          tagTaps = 0;
          launchBiboParade();
          discoverEgg('bibo-parade', {
            message: 'The 432M Bibo Parade marches across your screen!',
            playSound: false,
          });
        } else if (tagTaps >= 3) {
          this._spawnTitleBubble(e.clientX + 40, e.clientY + 26, `${5 - tagTaps} MORE FOR PARADE…`, false);
        }
      });
    }

    // 4) Version line 7-tap (Android Dev style!) -> Opens Secret Field Tape!
    if (this.dom.splashVersionLine) {
      let verTaps = 0;
      let verTimer = null;
      this.dom.splashVersionLine.addEventListener('click', (e) => {
        unlockAudio();
        verTaps += 1;
        clearTimeout(verTimer);
        verTimer = setTimeout(() => {
          verTaps = 0;
        }, 2000);
        if (verTaps >= 7) {
          verTaps = 0;
          discoverEgg('secret-field-tape', {
            message: 'Unlocked the Secret Field Tape & Pocket Soundboard!',
          });
          openSecretFieldTape();
        } else if (verTaps >= 4) {
          playBreadcrumbChime();
          this._spawnTitleBubble(
            e.clientX + 35,
            e.clientY - 26,
            `${7 - verTaps} TAPS TO FIELD TAPE…`,
            false
          );
        }
      });
    }
  }

  _trySecretSearchCode(rawQuery) {
    const q = rawQuery.trim().toLowerCase();
    const finish = (toastMsg, eggMsg) => {
      this.dom.searchInput.value = '';
      this.dom.searchResults.classList.add('hidden');
      this.setDestModalOpen(false);
      this.showToast(toastMsg);
      discoverEgg('secret-coords', { message: eggMsg, playSound: false });
    };

    if (/^(mega\s*chonk|chonk|chonky|bibo)$/.test(q)) {
      const next = this.ar.setMegaChonkMode(!this.ar.easterState.megaChonk);
      playMascotBoop(5);
      finish(
        next ? 'MEGA CHONK AR MODE! Bibo grew 1.8× fluffier!' : 'Bibo returned to normal size!',
        next ? 'Secret code "chonk" activated Mega Chonk AR Mode!' : 'Mega Chonk toggled off!'
      );
      return true;
    }

    if (/^(beacon|phantom beacon|six beacons|shrine|harbor)$/.test(q)) {
      playBeaconChord();
      this.spawnDemoTrail();
      this._spawnMeetupHudConfetti();
      finish(
        'PHANTOM BEACON TRAIL · 1/6 SIGNAL LOCKED!',
        'Secret code "beacon" spawned a Phantom Beacon Trail!'
      );
      return true;
    }

    if (/^(kenji|grandpa kenji|sunrise|6:30)$/.test(q)) {
      const next = !this.ar.easterState.sunrisePace;
      this.ar.setSunrisePace(next);
      playBeaconChord();
      finish(
        next
          ? "Grandpa Kenji's 6:30 AM Club! Bibo will wait extra patiently."
          : 'Back to normal explorer pace!',
        'Secret code "kenji" activated Cozy 6:30 AM Sunrise Pace!'
      );
      return true;
    }

    if (/^(432|432m|party|confetti|world tour)$/.test(q)) {
      playVictoryFanfare();
      this.ar.triggerPartyBurst();
      this._spawnMeetupHudConfetti();
      finish(
        '432M WORLD TOUR PARTY! Thanks for walking with Bibo!',
        'Secret code "432" triggered the 432M World Tour Party!'
      );
      return true;
    }

    if (/^(blue bibo|maya|aarav|high five|duo)$/.test(q)) {
      playVictoryFanfare();
      this.ar.triggerBuddyCelebrate();
      this._spawnMeetupHudConfetti();
      finish(
        'Maya & Aarav met under a Golden Beacon — Blue Bibo sends a High Five!',
        'Secret code "blue bibo" sent a Duo High Five across the map!'
      );
      return true;
    }

    if (/^(squad|conga|chain|trio|more bibos)$/.test(q)) {
      const nextNum = this._getTotalSquadSize() + 1;
      const colorHex = SQUAD_COLORS[(nextNum - 1) % SQUAD_COLORS.length];
      this.demoSquadFollowers.push({
        id: `demo-bibo-${nextNum}`,
        name: `BIBO #${nextNum}`,
        order: nextNum,
        colorHex,
      });
      playVictoryFanfare();
      this.ar.triggerBuddyCelebrate();
      this._spawnMeetupHudConfetti();
      this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.mode);
      finish(
        `SQUAD ×${nextNum}! Bibo #${nextNum} joined your marching AR squad!`,
        `Secret code "squad" added Bibo #${nextNum} to your marching formation!`
      );
      return true;
    }

    return false;
  }

  _spawnHudBubble(x, y, text, mega = false, { inset = 82, durationMs = 950 } = {}) {
    if (!this.dom.hudFxLayer) return;
    const margin = Math.min(inset, window.innerWidth / 2);
    const bx = Math.max(margin, Math.min(window.innerWidth - margin, x));
    const by = Math.max(92, Math.min(window.innerHeight - 100, y));
    const bubble = document.createElement('div');
    bubble.className = `boop-bubble${mega ? ' mega' : ''}`;
    bubble.style.left = `${bx}px`;
    bubble.style.top = `${by}px`;
    bubble.style.animationDuration = `${durationMs}ms`;
    bubble.textContent = text;
    this.dom.hudFxLayer.appendChild(bubble);
    setTimeout(() => bubble.remove(), durationMs + 150);
  }

  _spawnZapRing(x, y, isHit = true) {
    if (!this.dom.hudFxLayer) return;
    const ring = document.createElement('div');
    ring.className = `zap-ring${isHit ? '' : ' miss'}`;
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    this.dom.hudFxLayer.appendChild(ring);
    setTimeout(() => ring.remove(), 360);
  }

  _tryShootSkyCreature(clientX, clientY) {
    const locked = this.ar.lockSkyCreatureTarget(clientX, clientY);
    if (!locked) return false;
    unlockAudio();

    // Launch Nano Banana spinning Ninja Star or Throwing Kunai straight from the bottom edge of screen!
    const weaponType = this.weapons.throwAt({
      targetX: locked.sx,
      targetY: locked.sy,
      getTarget: () => this.ar.getSkyCreatureScreenPos(locked.id),
      durationMs: 195,
      onImpact: () => {
        const res = this.ar.hitSkyCreatureById(locked.id);
        if (!res) return;
        const ix = res.sx;
        const iy = res.sy;

        if (res.outcome === 'blocked') {
          playShieldClang();
          this._spawnZapRing(ix, iy, false);
          this._spawnHudBubble(ix, iy - 34, '🛡 SHIELDED! WAIT!', false);
          return;
        }

        if (res.outcome === 'damaged') {
          if (res.reaction === 'blink') {
            playBlinkPoof();
            this._spawnZapRing(ix, iy, true);
            this._spawnHudBubble(ix, iy - 34, `POOF! CATCH ME! (${res.hp}/${res.maxHp})`, false);
          } else if (res.reaction === 'armor-crack') {
            playMonsterHit(res.hp, res.maxHp);
            this._spawnZapRing(ix, iy, true);
            this._spawnHudBubble(ix, iy - 34, `ARMOR CRACK!! (${res.hp}/${res.maxHp})`, true);
          } else if (res.reaction === 'dodge') {
            playMonsterHit(res.hp, res.maxHp);
            this._spawnZapRing(ix, iy, true);
            this._spawnHudBubble(ix, iy - 34, `DODGED! (${res.hp}/${res.maxHp})`, false);
          } else {
            playMonsterHit(res.hp, res.maxHp);
            this._spawnZapRing(ix, iy, true);
            this._spawnHudBubble(ix, iy - 34, `BOSS HIT!! (${res.hp}/${res.maxHp})`, true);
          }
          return;
        }

        // Defeated!
        const now = performance.now();
        this._skyCombo = now - this._lastSkySaveAt < 6000 ? this._skyCombo + 1 : 1;
        this._lastSkySaveAt = now;
        this._skySaves += res.points || 1;

        if (res.isBoss) {
          playBossDefeat();
        } else {
          playCreaturePop(this._skyCombo);
        }
        this._spawnZapRing(ix, iy, true);

        if (this.dom.savesPill && this.dom.savesCount) {
          this.dom.savesPill.classList.remove('hidden');
          this.dom.savesCount.textContent = String(this._skySaves);
          this._popPill(this.dom.savesPill);
        }

        const isMega = res.isBoss || this._skyCombo >= 3 || locked.wasDiving;
        const hitWord = weaponType === 'kunai' ? 'BULLSEYE!!' : 'SLASH!!';
        const tag = res.isBoss
          ? `👑 BOSS SLAIN!! +${res.points} ⚡`
          : locked.wasDiving
            ? `SAVED BIBO!! +${res.points} ⚡`
            : res.points > 1
              ? `MONSTER KO!! +${res.points} ⚡`
              : this._skyCombo >= 2
                ? `${hitWord} ×${this._skyCombo}`
                : `${hitWord} ★`;
        this._spawnHudBubble(ix, iy - 32, tag, isMega);
      },
    });
    playWeaponThrow(weaponType);
    return true;
  }

  _handleArStageTap(clientX, clientY) {
    // 1) Shoot flying sky creatures first to save Bibo!
    if (this._tryShootSkyCreature(clientX, clientY)) {
      return;
    }

    // 2) Tap on Orange Bibo, Pet, or Blue Bibo for playful boops
    const hit = this.ar.hitTestBuddyTap(clientX, clientY);
    if (!hit) {
      // Throw a Ninja Star / Kunai from bottom edge toward the tapped spot when sky pests are buzzing!
      if (this.ar.hasActiveSkyCreatures()) {
        unlockAudio();
        const weaponType = this.weapons.throwAt({
          targetX: clientX,
          targetY: clientY,
          durationMs: 210,
          onImpact: () => this._spawnZapRing(clientX, clientY, false),
        });
        playWeaponThrow(weaponType);
      }
      return;
    }

    unlockAudio();
    if (hit.target === 'buddy') {
      this._arBoopCount += 1;
      addProgress({ boops: 1 });
      this._checkSoloMilestonesAndPassport();
      const isMega = this._arBoopCount % 5 === 0;
      playMascotBoop(this._arBoopCount);
      this.ar.triggerBuddyArBoop(isMega);
      const quips = ['FIELD BOOP!', 'FOLLOW ME!', 'ORB AHEAD!', 'TICKLES!!', 'AR MEGA CHONK!!'];
      const msg = isMega ? 'AR MEGA CHONK!!' : quips[(this._arBoopCount - 1) % 4];
      this._spawnHudBubble(hit.sx, hit.sy - 36, msg, isMega);
      if (this._arBoopCount === 1 || isMega) {
        discoverEgg('ar-boop', {
          message: isMega
            ? `AR MEGA CHONK ×${this._arBoopCount}! Bibo ballooned right on your trail!`
            : 'Field Boop! You poked Bibo right inside AR!',
          playSound: false,
        });
      }
    } else if (hit.target === 'pet') {
      playPetSqueak();
      this.ar.triggerPetArBoop();
      const petSounds = {
        'pet-duck': 'QUACK!! 🦆',
        'pet-shiba': 'BORK!! 🐕',
        'pet-kitsune': 'YIP YIP!! 🦊',
        'pet-wisp': '✨ SHINE!! ✨',
        'pet-tanuki': 'PONPOKO!! 🍃',
      };
      this._spawnHudBubble(hit.sx, hit.sy - 28, petSounds[hit.petId] || 'BOOP!!', false);
      discoverEgg('ar-boop', {
        message: 'You booped your Following Pet right on the trail!',
        playSound: false,
      });
    } else if (hit.target === 'partner') {
      playMascotBoop(3);
      this.ar.triggerPartnerWave();
      this._spawnHudBubble(hit.sx, hit.sy - 36, 'BLUE BIBO WAVE!! 💙', true);
      discoverEgg('ar-boop', {
        message: 'You waved directly at Blue Bibo in AR!',
        playSound: false,
      });
    }
  }

  _bindMascotBoops() {
    const peekers = document.querySelectorAll('.mascot-peek:not(#secret-blue-peek)');
    if (!peekers.length || !this.dom.mascotFxLayer) return;

    const quips = [
      'BOOP!',
      "I'M BIBO!",
      'TICKLES!',
      "I'M JUST FLUFFY!",
      'BIBO RUN!!',
      'CHUBBY POWER!',
      'WALK BIBO!',
      'NO TOUCHY!',
      'ORB TIME!',
      'MY NOSE!!',
    ];
    const colors = ['#ff4d1a', '#f4b400', '#f4eee2', '#1f6e43', '#2155cd'];
    let boopCount = 0;

    peekers.forEach((el) => {
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockAudio();

        boopCount += 1;
        addProgress({ boops: 1 });
        this._checkSoloMilestonesAndPassport();
        this._refreshMarketBadge();
        playMascotBoop(boopCount);

        const isMegaChonk = boopCount % 5 === 0;
        const isSpin = !isMegaChonk && boopCount % 3 === 0;
        const inner = el.querySelector('.mascot-inner');

        // Trigger jelly squish, 720 helicopter spin, or 2.15x MEGA CHONK inflation + cheer pose!
        const artCanvas = el.querySelector('.mascot-art');
        if (artCanvas) {
          artCanvas._cheerUntil = performance.now() + 900;
        }
        if (inner) {
          inner.classList.remove('fx-squish', 'fx-spin', 'fx-chonk');
          void inner.offsetWidth;
          inner.classList.add(isMegaChonk ? 'fx-chonk' : isSpin ? 'fx-spin' : 'fx-squish');
        }

        if (isMegaChonk) {
          this.dom.splash.classList.remove('screen-shake');
          void this.dom.splash.offsetWidth;
          this.dom.splash.classList.add('screen-shake');
        }

        // Update secret boop counter badge
        if (this.dom.boopCounter) {
          this.dom.boopCounter.classList.remove('hidden');
          this.dom.boopCounter.textContent = isMegaChonk
            ? `CHONK ×${boopCount}!`
            : `BOOPS ×${boopCount}`;
          this._popPill(this.dom.boopCounter);
        }

        // Spawn comic sticker speech bubble near tap point (clamped inside screen)
        const bx = Math.max(82, Math.min(window.innerWidth - 82, e.clientX));
        const by = Math.max(76, Math.min(window.innerHeight - 90, e.clientY));
        const bubble = document.createElement('div');
        bubble.className = `boop-bubble${isMegaChonk ? ' mega' : ''}`;
        bubble.style.left = `${bx}px`;
        bubble.style.top = `${by}px`;
        bubble.textContent = isMegaChonk
          ? 'MAXIMUM CHONK!!'
          : isSpin
            ? 'WEEEEEEE!!'
            : quips[(boopCount - 1) % quips.length];
        this.dom.mascotFxLayer.appendChild(bubble);
        setTimeout(() => bubble.remove(), 1000);

        // Shower crisp diamond confetti from the boop!
        const pieceCount = isMegaChonk ? 24 : 12;
        for (let i = 0; i < pieceCount; i++) {
          const piece = document.createElement('div');
          piece.className = 'boop-confetti';
          const angle = (Math.PI * 2 * i) / pieceCount + (Math.random() - 0.5) * 0.4;
          const dist = (isMegaChonk ? 110 : 65) + Math.random() * 85;
          piece.style.left = `${e.clientX}px`;
          piece.style.top = `${e.clientY}px`;
          piece.style.background = colors[i % colors.length];
          piece.style.setProperty('--dx', `${Math.round(Math.cos(angle) * dist)}px`);
          piece.style.setProperty('--dy', `${Math.round(Math.sin(angle) * dist)}px`);
          piece.style.setProperty('--rot', `${Math.round((Math.random() - 0.5) * 540)}deg`);
          this.dom.mascotFxLayer.appendChild(piece);
          setTimeout(() => piece.remove(), 850);
        }

        // Every even boop starting at 4: launch a runaway spinning mini in-game Bibo across the whole screen!
        if (boopCount >= 4 && boopCount % 2 === 0) {
          const zoomie = document.createElement('div');
          zoomie.className = 'zoomie-mascot';
          const fromLeft = e.clientX < window.innerWidth * 0.5;
          const sy = Math.max(80, Math.min(window.innerHeight - 160, e.clientY));
          const ey = Math.max(80, Math.min(window.innerHeight - 160, window.innerHeight - sy));
          zoomie.style.setProperty('--sx', fromLeft ? '-90px' : `${window.innerWidth + 20}px`);
          zoomie.style.setProperty('--ex', fromLeft ? `${window.innerWidth + 90}px` : '-110px');
          zoomie.style.setProperty('--sy', `${sy}px`);
          zoomie.style.setProperty('--ey', `${ey}px`);
          const zCanvas = document.createElement('canvas');
          zCanvas.width = 160;
          zCanvas.height = 160;
          zCanvas.style.width = '84px';
          zCanvas.style.height = '84px';
          this._drawTitleBiboToCanvas(zCanvas, { cheer: true });
          zoomie.appendChild(zCanvas);
          this.dom.mascotFxLayer.appendChild(zoomie);
          setTimeout(() => zoomie.remove(), 1100);
        }
      });
    });
  }

  _getAllSquadFollowers() {
    return [...this.duo.getSquadFollowers(), ...this.demoSquadFollowers];
  }

  _getTotalSquadSize() {
    return this.duo.squadSize + this.demoSquadFollowers.length;
  }

  _onBeaconProposal(proposal) {
    if (!this.dom.beaconConsentCard) return;
    if (!proposal) {
      this.dom.beaconConsentCard.classList.add('hidden');
      return;
    }
    this.dom.beaconConsentCard.classList.remove('hidden');
    if (this.dom.beaconConsentDist) {
      const dir = proposal.direction ? ` · ${proposal.direction}` : '';
      this.dom.beaconConsentDist.textContent = `${proposal.distanceBand || 'NEARBY'}${dir}`;
    }
    if (this.dom.beaconConsentTitle) {
      this.dom.beaconConsentTitle.textContent = `Meet ${proposal.partnerName} at ${proposal.beacon.name}?`;
    }
    if (this.dom.beaconConsentNote) {
      this.dom.beaconConsentNote.textContent = proposal.myConsent
        ? `Waiting for ${proposal.partnerName} to confirm… (Exact GPS is never shared)`
        : 'Both Bibos walk to this shared public landmark. Exact GPS is never shared.';
    }
    if (this.dom.btnBeaconAccept) {
      this.dom.btnBeaconAccept.disabled = Boolean(proposal.myConsent);
      this.dom.btnBeaconAccept.textContent = proposal.myConsent ? 'Waiting…' : '✓ Walk There';
    }
    playBeaconChord();
  }

  _openSafetyModal() {
    if (!this.dom.safetyModal || !this.duo.partner) return;
    const beaconName = this.duo.beacon?.name || 'Public Golden Beacon';
    const p = this.duo.partner;
    const band = p.arrivedAtBeacon
      ? 'AT BEACON NOW!'
      : `${p.distanceBand || 'ON THE WAY'}${p.direction ? ` · ${p.direction}` : ''}`;
    if (this.dom.safetyBeaconName) {
      this.dom.safetyBeaconName.textContent = `⭐ ${beaconName.toUpperCase()}`;
    }
    if (this.dom.safetyStatusText) {
      this.dom.safetyStatusText.textContent =
        `${p.name} (${band}) — both Bibos walk to this neutral public spot. Exact GPS is never shared.`;
    }
    if (this.dom.safetyExpiryText) {
      const mins = this.duo.getBeaconRemainingMinutes();
      this.dom.safetyExpiryText.textContent =
        `⏳ Auto-expires in ${mins}m · Private authenticated room (${this.duo.myName})`;
    }
    if (this.dom.qrHandshakeBox) {
      const code = this.duo.myHandshakeCode;
      if (code) {
        this.dom.qrHandshakeBox.classList.remove('hidden');
        if (this.dom.qrHandshakeCode) {
          this.dom.qrHandshakeCode.textContent = formatHandshakeCode(code);
        }
        if (this.dom.qrHandshakeCanvas) {
          drawHandshakeQrCanvas(this.dom.qrHandshakeCanvas, code);
        }
      } else {
        this.dom.qrHandshakeBox.classList.add('hidden');
      }
    }
    this.dom.safetyModal.classList.remove('hidden');
  }

  _onDuoStatus(status, partner, beacon) {
    if (!this.dom.duoPill || !this.dom.duoText) return;
    this.dom.duoPill.classList.remove('hidden');
    const squadSize = this._getTotalSquadSize();
    const nextNum = squadSize + 1;
    if (status === 'matched' && partner) {
      this.dom.duoPill.classList.add('matched');
      this._refreshDuoLabel(partner, beacon);
    } else if (status === 'pending_consent') {
      this.dom.duoPill.classList.add('matched');
      this.dom.duoText.textContent = '⭐ GOLDEN BEACON INVITE — CONFIRM BELOW';
    } else if (squadSize > 1) {
      this.dom.duoPill.classList.add('matched');
      this.dom.duoText.textContent = `SQUAD ×${squadSize} · FINDING BEACON #${nextNum}…`;
    } else {
      this.dom.duoPill.classList.remove('matched');
      const stamps = loadProfile().daily.stamps.length;
      const total = DAILY_PASSPORT_TASKS.length;
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      this.dom.duoText.textContent = `${offline ? 'SOLO OFFLINE' : 'SOLO'} · ${this._activeChapterName} · ${stamps}/${total} ★`;
    }
  }

  _onDuoMatched({ beacon, partner, targetNumber }) {
    this.duoMeetupCelebrated = false;
    this._promptedQrAtBeacon = false;
    this.duoRouteTarget = null;
    this._lastDuoRouteAt = 0;
    this.ar.clearDuoMeetup();
    playBeaconChord();
    this._popPill(this.dom.duoPill);

    const beaconName = beacon?.name || 'Golden Beacon';
    const squadSize = this._getTotalSquadSize();
    const nextNum = targetNumber || squadSize + 1;
    this.showToast(
      `⭐ GOLDEN BEACON LOCKED: ${beaconName}! Follow Bibo to meet ${partner.name} (#${nextNum})!`
    );
    this._routeToGoldenBeacon(beacon, { force: true });
    this._refreshDuoLabel(partner, beacon);
  }

  _routeToGoldenBeacon(beacon, { force = false } = {}) {
    if (
      !beacon ||
      !this.sensors.hasRealGps ||
      typeof beacon.lat !== 'number' ||
      typeof beacon.lng !== 'number'
    ) {
      return;
    }
    if (this.isRouting) return;
    if (!force && this.duoRouteTarget && this.duoRouteTarget.id === beacon.id) {
      return;
    }

    this.duoRouteTarget = { id: beacon.id, lat: beacon.lat, lng: beacon.lng, name: beacon.name };
    this._lastDuoRouteAt = Date.now();

    const dist = haversineDistance(this.sensors.position, beacon);
    if (dist < 18) {
      this.plannerMode = 'custom';
      this.isAutoStarterQuest = false;
      this.obstacles = [];
      this.rawCheckpoints = [{ lat: beacon.lat, lng: beacon.lng, label: beacon.name, isMilestone: true }];
      this.waypoints = [{ lat: beacon.lat, lng: beacon.lng, label: beacon.name, isMilestone: true }];
      this.activeIndex = 0;
      this._collectedOrbOffset = 0;
      this._clearPendingRouteRetry();
      this.victoryShown = false;
      this.questStartSteps = this.sensors.steps;
      this.ar.resetTrailBuddy();
      return;
    }

    this._setDestination({
      lat: beacon.lat,
      lng: beacon.lng,
      label: beacon.name || 'Golden Beacon',
    });
  }

  _onDuoPartnerState(partner, beacon) {
    this._refreshDuoLabel(partner, beacon);
    // When both explorers reach the Golden Beacon, prompt physical QR/code handshake!
    if (
      !this.duoMeetupCelebrated &&
      !this._promptedQrAtBeacon &&
      this.duo.isAtBeacon() &&
      partner &&
      partner.arrivedAtBeacon
    ) {
      this._promptedQrAtBeacon = true;
      playBeaconChord();
      this.showToast(`Both Bibos at ⭐ ${beacon?.name || 'Golden Beacon'}! Scan QR or enter code to High Five!`);
      this._openSafetyModal();
    }
  }

  _celebrateDuoMeetup(partner) {
    if (this.duoMeetupCelebrated) return;
    // Defense-in-depth: require verified GPS arrival at the shared PUBLIC Golden Beacon on BOTH sides!
    if (!partner || !this.duo.isAtBeacon() || !partner.arrivedAtBeacon) {
      return;
    }
    const partnerSnapshot = { ...partner };
    const joined = this.duo.confirmMeetup({ broadcast: true, joinedMember: partnerSnapshot });
    if (!joined) return;
    const squadSize = this._getTotalSquadSize();
    const nextBiboNumber = squadSize + 1;
    this._playSquadJoinCelebration(partnerSnapshot, squadSize, nextBiboNumber);
  }

  _playSquadJoinCelebration(partner, squadSize, nextBiboNumber) {
    if (this.duoMeetupCelebrated) return;
    this.duoMeetupCelebrated = true;
    // Mark current meetup trail finished immediately so the final orb CANNOT double-award a solo chapter!
    this._routeVersion += 1;
    this.isRouting = false;
    this.duoRouteTarget = null;
    this.activeIndex = this.waypoints.length;

    const partnerName = partner?.name || `BIBO #${squadSize}`;
    addProgress({ duos: 1 });
    this._refreshMarketBadge();

    playVictoryFanfare();
    this.ar.triggerDuoMeetup(partner);
    this._spawnMeetupHudConfetti();
    this.showToast(
      `SQUAD ×${squadSize}! ${partnerName} joined — now find Bibo #${nextBiboNumber} together!`
    );

    // Give the player ~2.8s to watch the AR hug, high-five & confetti explosion before showing the card!
    setTimeout(() => {
      if (!this.victoryShown) {
        this._showVictoryCard({
          isDuo: true,
          partnerName,
          squadSize,
          nextBiboNumber,
          orbs: Math.max(this.activeIndex, this.waypoints.length),
        });
      }
    }, 2800);
  }

  _spawnMeetupHudConfetti() {
    if (!this.dom.hudFxLayer) return;
    const colors = ['#ff4d1a', '#f4b400', '#2155cd', '#f4eee2', '#ff4d6d', '#1f6e43'];

    // Falling paper confetti shower across the whole camera view
    for (let i = 0; i < 48; i++) {
      const el = document.createElement('div');
      el.className = 'meetup-confetti';
      const w = 9 + Math.round(Math.random() * 9);
      const h = 6 + Math.round(Math.random() * 8);
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.style.left = `${Math.round(Math.random() * 100)}vw`;
      el.style.background = colors[i % colors.length];
      el.style.animationDelay = `${(Math.random() * 0.9).toFixed(2)}s`;
      el.style.setProperty('--dur', `${(1.9 + Math.random() * 1.4).toFixed(2)}s`);
      el.style.setProperty('--drift', `${Math.round((Math.random() - 0.5) * 180)}px`);
      el.style.setProperty('--spin', `${Math.round((Math.random() > 0.5 ? 1 : -1) * (360 + Math.random() * 540))}deg`);
      this.dom.hudFxLayer.appendChild(el);
      setTimeout(() => el.remove(), 4200);
    }

    // Floating hearts rising from the hug!
    for (let h = 0; h < 10; h++) {
      const heart = document.createElement('div');
      heart.className = 'meetup-heart';
      heart.textContent = h % 3 === 0 ? '💛' : h % 3 === 1 ? '🧡' : '💙';
      heart.style.left = `${22 + Math.round(Math.random() * 56)}vw`;
      heart.style.animationDelay = `${(0.5 + Math.random() * 1.1).toFixed(2)}s`;
      heart.style.setProperty('--dur', `${(1.8 + Math.random() * 0.9).toFixed(2)}s`);
      heart.style.setProperty('--drift', `${Math.round((Math.random() - 0.5) * 90)}px`);
      this.dom.hudFxLayer.appendChild(heart);
      setTimeout(() => heart.remove(), 4000);
    }
  }

  _checkSoloMilestonesAndPassport({ stepsNow = null } = {}) {
    // 1) Celebrate outdoor step milestones so walking alone always feels cheered on!
    if (typeof stepsNow === 'number') {
      while (
        this._nextStepMilestoneIdx < this._stepMilestones.length &&
        stepsNow >= this._stepMilestones[this._nextStepMilestoneIdx]
      ) {
        const target = this._stepMilestones[this._nextStepMilestoneIdx];
        this._nextStepMilestoneIdx += 1;
        // Bonus milestone orbs credit lifetime spendable orbs only (not daily trail-orb count!)
        addProgress({ orbs: 1, countOrbsTowardDaily: false });
        playBeaconChord();
        this.ar.triggerBuddyCelebrate();
        this._popPill(this.dom.stepPill);
        this._popPill(this.dom.orbPill);
        this.showToast(`${target.toLocaleString()} STEPS!! Bibo cheered & dropped +1 Bonus Orb!`);
      }
    }

    // 2) Evaluate today's 3-stamp Solo Explorer Passport!
    const pass = evaluateDailyPassport();
    if (pass.newlyEarned.length > 0) {
      this._refreshMarketBadge();
      this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.mode);
      this._popPill(this.dom.duoPill);
      this.ar.triggerBuddyCelebrate();
      if (pass.allComplete) {
        playVictoryFanfare();
        this._spawnMeetupHudConfetti();
        this.showToast(
          `DAILY PASSPORT COMPLETE (3/3 ★)!! +${pass.bonusOrbs} Bonus Orbs earned!`
        );
      } else {
        playBeaconChord();
        const names = pass.newlyEarned.map((t) => t.title).join(' & ');
        this.showToast(
          `PASSPORT STAMP (${pass.stampsCount}/${pass.totalStamps} ★): ${names}! +${pass.bonusOrbs} Orbs`
        );
      }
    }
  }

  _showVictoryCard({
    isDuo = false,
    partnerName = '',
    squadSize = 2,
    nextBiboNumber = 3,
    orbs = 0,
    label = '',
    chapterName = '',
    nextChapterName = '',
  } = {}) {
    this.victoryShown = true;
    const questSteps = Math.max(0, this.sensors.steps - this.questStartSteps);
    this.dom.victoryOrbs.textContent = String(orbs);
    this.dom.victorySteps.textContent = (questSteps || this.sensors.steps).toLocaleString();

    if (isDuo) {
      if (this.dom.victoryArt) this.dom.victoryArt.src = './assets/art/bibo-duo-meetup.jpg';
      if (this.dom.victoryStamp) {
        this.dom.victoryStamp.textContent = `SQUAD ×${squadSize}!`;
        this.dom.victoryStamp.classList.add('duo');
      }
      if (this.dom.victoryTitle) {
        this.dom.victoryTitle.textContent =
          squadSize === 2 ? '2 BIBOS MET!' : `BIBO #${squadSize} FOUND!`;
      }
      this.dom.victorySummary.textContent =
        `${partnerName} teamed up with your Bibo! Walk together to find Bibo #${nextBiboNumber} next.`;
      if (this.dom.btnVictoryNew) {
        this.dom.btnVictoryNew.textContent = `Find Bibo #${nextBiboNumber} →`;
      }
    } else {
      const stamps = loadProfile().daily.stamps.length;
      if (this.dom.victoryArt) this.dom.victoryArt.src = './assets/art/bibo-victory-badge.jpg';
      if (this.dom.victoryStamp) {
        this.dom.victoryStamp.textContent =
          stamps >= DAILY_PASSPORT_TASKS.length ? '3/3 DAILY STAMPS ★' : 'CHAPTER CLEARED!';
        this.dom.victoryStamp.classList.remove('duo');
      }
      if (this.dom.victoryTitle) {
        this.dom.victoryTitle.textContent = chapterName || 'QUEST COMPLETE';
      }
      this.dom.victorySummary.textContent = nextChapterName
        ? `Every orb collected! Next solo walk: ${nextChapterName}.`
        : label
          ? `Reached ${label}.`
          : 'Every orb on the trail collected.';
      if (this.dom.btnVictoryNew) {
        this.dom.btnVictoryNew.textContent = nextChapterName ? 'Next Chapter →' : 'New Quest';
      }
    }
    this.dom.victoryModal.classList.remove('hidden');
  }

  _onDuoPartnerWave(wave) {
    playMascotBoop(3);
    this.ar.triggerPartnerWave();
    this._popPill(this.dom.duoPill);
    this.showToast(`${wave.name || 'Partner'} waved at you!`);
  }

  _onDuoPartnerLeft(name, { wasSquadmate = false, reason = 'left' } = {}) {
    const hadPartnerRoute = Boolean(this.duoRouteTarget);
    this.duoMeetupCelebrated = false;
    this.duoRouteTarget = null;
    this._lastDuoRouteAt = 0;
    this.ar.clearDuoMeetup();
    if (wasSquadmate) {
      this.showToast(`${name} stepped away (Squad ×${this._getTotalSquadSize()})`);
      return;
    }

    // Clear departed partner's route immediately so the player is NEVER led to a ghost location!
    if (hadPartnerRoute) {
      this.spawnDemoTrail({ auto: false, silent: true });
    }
    if (reason === 'expired') {
      this.showToast('Golden Beacon expired after 20m — switched back to solo trail.');
    } else if (reason === 'blocked') {
      this.showToast('Meetup ended & explorer blocked.');
    } else if (reason === 'too-far') {
      this.showToast(`${name} was over 5 km away — searching closer Golden Beacons…`);
    } else {
      this.showToast(`${name} left — switched back to your nearby solo trail!`);
    }
  }

  _refreshDuoLabel(partner, beacon = this.duo.beacon) {
    if (!this.dom.duoText || !partner) return;
    const beaconLabel = beacon?.name ? beacon.name.slice(0, 18) : 'BEACON';
    const band = partner.arrivedAtBeacon
      ? 'AT BEACON!'
      : `${partner.distanceBand || 'ON THE WAY'}${partner.direction ? ` ${partner.direction}` : ''}`;
    this.dom.duoText.textContent = `⭐ ${beaconLabel} · ${partner.name} (${band}) · SAFETY`;
  }

  _startLiveRunServices() {
    if (this._stopLiveBiboCounter) {
      const stopFn = this._stopLiveBiboCounter;
      this._stopLiveBiboCounter = null;
      stopFn().catch(() => {});
    }
    this.duo.start({
      lat: this.sensors.position.lat,
      lng: this.sensors.position.lng,
      hasGps: this.sensors.hasRealGps,
      heading: this.sensors.heading,
      steps: this.sensors.steps,
      orbs: this.activeIndex,
      totalOrbs: this.waypoints.length,
    });
  }

  _beginRunTelemetry() {
    if (this._runSession) return;
    const now = Date.now();
    this._runSession = {
      id: `run-${now}-${Math.random().toString(36).slice(2, 6)}`,
      startedAt: now,
      lastTickAt: now,
      elapsedSec: 0,
      orbs: 0,
      quests: 0,
      startSteps: this.sensors.steps || 0,
    };
    addProgress({ runs: 1 });
    upsertRunHistory({
      id: this._runSession.id,
      startedAt: now,
      durationSec: 0,
      steps: 0,
      orbs: 0,
      quests: 0,
      chapter: this._activeChapterName || 'Trail Run',
    });

    const flush = () => this._flushRunTelemetry();
    clearInterval(this._runTimerId);
    this._runTimerId = setInterval(flush, 5000);
    if (!this._boundRunFlush) {
      this._boundRunFlush = () => {
        if (document.hidden) flush();
        else if (this._runSession) this._runSession.lastTickAt = Date.now();
      };
      document.addEventListener('visibilitychange', this._boundRunFlush);
      window.addEventListener('pagehide', flush);
    }
  }

  _flushRunTelemetry() {
    const s = this._runSession;
    if (!s || !document.body.classList.contains('bibo-ar-running')) return;
    const now = Date.now();
    const rawDeltaSec = Math.floor((now - s.lastTickAt) / 1000);
    // Cap single tick delta at 60s so phone sleep doesn't inflate active time
    const deltaSec = document.hidden ? 0 : Math.max(0, Math.min(60, rawDeltaSec));
    if (deltaSec > 0) {
      s.elapsedSec += deltaSec;
      s.lastTickAt = now;
      addProgress({ activeSeconds: deltaSec });
    } else if (!document.hidden && rawDeltaSec > 60) {
      s.lastTickAt = now;
    }
    const runSteps = Math.max(0, (this.sensors.steps || 0) - s.startSteps);
    upsertRunHistory({
      id: s.id,
      startedAt: s.startedAt,
      durationSec: s.elapsedSec,
      steps: runSteps,
      orbs: s.orbs,
      quests: s.quests,
      chapter: this._activeChapterName || 'Trail Run',
    });
  }

  _revealGameHud() {
    const popIn = (el) => {
      if (!el) return;
      el.classList.remove('hidden');
      el.classList.add('hud-reveal-in');
      // Drop the class afterwards so the forwards-fill never locks :active press transforms
      el.addEventListener('animationend', () => el.classList.remove('hud-reveal-in'), { once: true });
      setTimeout(() => el.classList.remove('hud-reveal-in'), 600);
    };
    this.dom.bottomDock.classList.remove('hidden');
    popIn(this.dom.topHud);
    popIn(this.dom.btnSnapPostcard);
  }

  async _crumplePosterAndRevealGame() {
    document.body.classList.add('bibo-ar-running');
    this._isCrumpling = true;
    try {
      await playPosterCrumpleDrop({
        splashEl: this.dom.splash,
        sheetEl: this.dom.posterSheet,
        foldEl: this.dom.posterFoldOverlay,
        canvasEl: this.dom.posterCrumpleCanvas,
        registerFrameHook: (stepFn) => {
          this._crumpleStepFn = stepFn;
          return () => {
            if (this._crumpleStepFn === stepFn) {
              this._crumpleStepFn = null;
            }
          };
        },
        onStart: () => {
          playPaperCrumpleDrop();
        },
        onBallFormed: () => {
          if (this.ar && typeof this.ar.triggerBuddyCelebrate === 'function') {
            this.ar.triggerBuddyCelebrate();
          }
        },
        onRevealHud: () => {
          this._revealGameHud();
        },
      });
    } catch {
      // Fallback: guarantee game reveal even if anything fails
    } finally {
      this._isCrumpling = false;
      this._crumpleStepFn = null;
      this._enterApp();
    }
  }

  _enterApp() {
    document.body.classList.add('bibo-ar-running');
    this.dom.splash.classList.add('hidden');
    this.dom.topHud.classList.remove('hidden');
    this.dom.bottomDock.classList.remove('hidden');
    if (this.dom.btnSnapPostcard) {
      this.dom.btnSnapPostcard.classList.remove('hidden');
    }
  }

  _popPill(el) {
    if (!el) return;
    el.classList.remove('pop');
    void el.offsetWidth;
    el.classList.add('pop');
    setTimeout(() => el.classList.remove('pop'), 220);
  }

  async _onWebXREnd() {
    document.documentElement.classList.remove('xr-active');
    document.body.classList.remove('xr-active');
    this.opticalFlow.reset();
    this.vio.reset();

    if (!document.body.classList.contains('bibo-ar-running')) return;

    // Seamlessly fall back to standard camera + optical flow stabilization
    this.yolo.resize();
    const ok = await this.sensors.startCamera();
    if (ok) {
      this.dom.video.classList.add('active');
      this.yolo.resize();
      if (this._yoloWanted && !this.yolo.enabled && !this.yolo.loading) {
        this._enableYoloRadar({ silent: false });
      }
    } else if (this._yoloWanted) {
      this._setYoloButtonState('off', 'YOLO');
      this.showToast('Could not open camera for YOLO radar — check camera permission.');
    }
  }

  setDestModalOpen(open) {
    this.dom.destModal.classList.toggle('hidden', !open);
    if (!open) {
      this.dom.searchResults.classList.add('hidden');
    } else {
      setTimeout(() => this.dom.searchInput.focus(), 60);
    }
  }

  async _setDestination(point) {
    this._clearPendingRouteRetry();
    this.plannerMode = 'route';
    this.isAutoStarterQuest = false;
    this.rawCheckpoints = [{ ...point, label: point.label || 'Destination', isMilestone: true }];
    this.obstacles = [];
    this._collectedOrbOffset = 0;
    this._offRouteStreak = 0;
    this.questStartSteps = this.sensors.steps;
    await this._rebuildTrail({ preserveExistingOnError: this.waypoints.length > 0, preserveProgress: false });
  }

  _clearPendingRouteRetry() {
    this._pendingRouteRetry = null;
    if (this._routeRetryTimer) {
      clearTimeout(this._routeRetryTimer);
      this._routeRetryTimer = null;
    }
  }

  _scheduleRouteRetry({ preserveExistingOnError = true, preserveProgress = false } = {}) {
    if (this.plannerMode !== 'route' || this.rawCheckpoints.length === 0) return;
    const prevAttempts = this._pendingRouteRetry ? this._pendingRouteRetry.attempts : 0;
    const attempts = prevAttempts + 1;
    const delaysMs = [6000, 12000, 20000, 30000];
    const delayMs = delaysMs[Math.min(attempts - 1, delaysMs.length - 1)];

    this._pendingRouteRetry = {
      preserveExistingOnError,
      preserveProgress,
      attempts,
      routeVersion: this._routeVersion,
    };
    if (this._routeRetryTimer) {
      clearTimeout(this._routeRetryTimer);
    }
    this._routeRetryTimer = setTimeout(() => {
      this._routeRetryTimer = null;
      this._retryPendingRoute();
    }, delayMs);
  }

  async _retryPendingRoute({ immediate = false } = {}) {
    const pending = this._pendingRouteRetry;
    if (!pending || this.isRouting) return;
    if (pending.routeVersion !== this._routeVersion || this.rawCheckpoints.length === 0) {
      this._clearPendingRouteRetry();
      return;
    }
    if (immediate && this._routeRetryTimer) {
      clearTimeout(this._routeRetryTimer);
      this._routeRetryTimer = null;
    }
    await this._rebuildTrail({
      preserveExistingOnError: pending.preserveExistingOnError,
      preserveProgress: pending.preserveProgress,
      isRetry: true,
    });
  }

  async _rebuildTrail({
    preserveExistingOnError = false,
    preserveProgress = false,
    isRetry = false,
  } = {}) {
    const routeVer = ++this._routeVersion;
    if (this.rawCheckpoints.length === 0) {
      this._clearPendingRouteRetry();
      this.waypoints = [];
      this.activeIndex = 0;
      this._collectedOrbOffset = 0;
      return;
    }

    const pos = this.sensors.position;
    const checkpointsSnapshot = this.rawCheckpoints.map((pt) => ({ ...pt }));
    const lastLabel =
      checkpointsSnapshot[checkpointsSnapshot.length - 1]?.label || 'Destination';
    this.isRouting = true;
    this.victoryShown = false;

    try {
      if (this.plannerMode === 'route') {
        const via = [pos, ...checkpointsSnapshot];
        const result = await fetchWalkingRoute(via);

        // If user cleared or changed the trail while routing was in flight, safely discard!
        if (routeVer !== this._routeVersion || this.rawCheckpoints.length === 0) {
          return;
        }

        if (!result.ok || !result.coordinates || result.coordinates.length === 0) {
          // NEVER delete an active trail or hide Bibo when routing fails — keep progress & auto-retry!
          this._scheduleRouteRetry({
            preserveExistingOnError: preserveExistingOnError || this.waypoints.length > 0,
            preserveProgress,
          });
          if (!isRetry) {
            this.showToast(
              this.waypoints.length > 0
                ? 'Connection dropped — keeping your trail & retrying route…'
                : 'Walking route offline — will auto-retry when signal returns.'
            );
          }
          return;
        }

        // Route succeeded — cancel any retry timer and preserve collected orb progress on reroute!
        this._clearPendingRouteRetry();
        this._offRouteStreak = 0;

        // Densify walking route into ~18m AR orbs
        const dense = densifyRoute(result.coordinates, 18);
        if (dense.length > 1 && haversineDistance(pos, dense[0]) < 8) {
          dense.shift();
        }
        if (dense.length > 0) {
          dense[dense.length - 1].label = lastLabel;
          dense[dense.length - 1].isMilestone = true;
        }
        if (preserveProgress && this.activeIndex > 0) {
          this._collectedOrbOffset += this.activeIndex;
        } else if (!preserveProgress) {
          this._collectedOrbOffset = 0;
        }
        this.waypoints = dense;
      } else {
        this._clearPendingRouteRetry();
        this._collectedOrbOffset = 0;
        this.waypoints = densifyRoute(checkpointsSnapshot, 22);
      }

      this.activeIndex = 0;
      if (!preserveProgress) {
        this.ar.resetTrailBuddy();
      }
      this._saveActiveTrail();
      const totalOrbs = this._collectedOrbOffset + this.waypoints.length;
      this.showToast(
        isRetry
          ? `Route restored — ${this.waypoints.length} orbs ahead!`
          : preserveProgress
            ? `Route updated — ${this.waypoints.length} orbs left (${this._collectedOrbOffset}/${totalOrbs})`
            : `${this.waypoints.length} orbs ahead`
      );
    } finally {
      if (routeVer === this._routeVersion) {
        this.isRouting = false;
      }
    }
  }

  spawnDemoTrail({ auto = false, silent = false } = {}) {
    this._clearPendingRouteRetry();
    this._routeVersion += 1;
    this.isRouting = false;
    this.plannerMode = 'custom';
    this.isAutoStarterQuest = auto;
    this.obstacles = [];
    this._collectedOrbOffset = 0;
    this._offRouteStreak = 0;
    const chapter = SOLO_CHAPTERS[this._soloChapterIdx % SOLO_CHAPTERS.length];
    this._activeChapterName = chapter.name;
    const faceHeading =
      this.ar.isXRActive && this.ar.xrLastEffectiveHeading !== null
        ? this.ar.xrLastEffectiveHeading
        : this.sensors.heading;
    this._starterOrigin = { lat: this.sensors.position.lat, lng: this.sensors.position.lng };
    this._starterHeading = faceHeading;
    this.rawCheckpoints = buildDemoTrail(this.sensors.position, this._soloChapterIdx, faceHeading);
    this.realignedStarterToHeading = Boolean(this.sensors.hasCompass);
    this.waypoints = densifyRoute(this.rawCheckpoints, 16);
    this.activeIndex = 0;
    this.victoryShown = false;
    this.questStartSteps = this.sensors.steps;
    this.ar.clearDuoMeetup();
    this.ar.resetTrailBuddy();
    this._saveActiveTrail();
    this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.mode);
    if (!silent) {
      this.showToast(`${chapter.name} · ${this.waypoints.length} orbs ahead!`);
    }
  }

  _saveActiveTrail() {
    try {
      if (!this.waypoints || this.waypoints.length === 0 || this.activeIndex >= this.waypoints.length) {
        localStorage.removeItem(ACTIVE_TRAIL_STORAGE_KEY);
        return;
      }
      const payload = {
        savedAt: Date.now(),
        plannerMode: this.plannerMode,
        rawCheckpoints: this.rawCheckpoints,
        waypoints: this.waypoints,
        activeIndex: this.activeIndex,
        collectedOrbOffset: this._collectedOrbOffset,
        activeChapterName: this._activeChapterName,
        soloChapterIdx: this._soloChapterIdx,
        isAutoStarterQuest: this.isAutoStarterQuest,
      };
      localStorage.setItem(ACTIVE_TRAIL_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota / private mode
    }
  }

  _clearSavedTrail() {
    try {
      localStorage.removeItem(ACTIVE_TRAIL_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  _restoreSavedTrailIfNear() {
    try {
      const raw = localStorage.getItem(ACTIVE_TRAIL_STORAGE_KEY);
      if (!raw) return false;
      const saved = JSON.parse(raw);
      if (
        !saved ||
        !saved.savedAt ||
        Date.now() - saved.savedAt > ACTIVE_TRAIL_TTL_MS ||
        !Array.isArray(saved.waypoints) ||
        saved.waypoints.length === 0
      ) {
        this._clearSavedTrail();
        return false;
      }
      const idx = Math.max(0, Math.min(saved.waypoints.length - 1, Number(saved.activeIndex) || 0));
      const collectedSoFar = (Number(saved.collectedOrbOffset) || 0) + idx;
      // Only restore if the player actually made progress or chose a custom destination
      if (collectedSoFar === 0 && saved.isAutoStarterQuest) {
        return false;
      }
      const nextWp = saved.waypoints[idx];
      if (this.sensors.hasRealGps && nextWp && haversineDistance(this.sensors.position, nextWp) > 1500) {
        this._clearSavedTrail();
        return false;
      }
      this.plannerMode = saved.plannerMode === 'route' ? 'route' : 'custom';
      this.rawCheckpoints = Array.isArray(saved.rawCheckpoints) ? saved.rawCheckpoints : [];
      this.waypoints = saved.waypoints;
      this.activeIndex = idx;
      this._collectedOrbOffset = Math.max(0, Number(saved.collectedOrbOffset) || 0);
      if (saved.activeChapterName) this._activeChapterName = saved.activeChapterName;
      if (Number.isFinite(saved.soloChapterIdx)) this._soloChapterIdx = saved.soloChapterIdx;
      this.isAutoStarterQuest = Boolean(saved.isAutoStarterQuest);
      this.reanchoredStarterToGps = true;
      this.realignedStarterToHeading = true;
      this.victoryShown = false;
      this._onDuoStatus(this.duo.status, this.duo.partner, this.duo.mode);
      const total = this._collectedOrbOffset + this.waypoints.length;
      this.showToast(`Resumed trail (${collectedSoFar}/${total} orbs)!`);
      return true;
    } catch {
      return false;
    }
  }

  clearTrail() {
    this._clearPendingRouteRetry();
    this._clearSavedTrail();
    this._routeVersion += 1;
    this.isRouting = false;
    this.rawCheckpoints = [];
    this.waypoints = [];
    this.obstacles = [];
    this.activeIndex = 0;
    this._collectedOrbOffset = 0;
    this._offRouteStreak = 0;
    this.victoryShown = false;
    this.isAutoStarterQuest = false;
    this.ar.clearDuoMeetup();
    this.ar.resetTrailBuddy();
    this.showToast('Trail cleared');
  }

  /**
   * User tapped "DETOUR" — switches away from any far-away Bibo and immediately searches
   * for the NEAREST live Bibo from the player's current GPS location right now!
   */
  async detourToNearestBibo() {
    unlockAudio();
    playRerouteChime();
    this._popPill(this.dom.btnObstacle);
    if (this.dom.duoPill) this._popPill(this.dom.duoPill);

    const curPos =
      (this.ar.isXRActive && this.ar.xrLastEffectivePos) || this.sensors.position;

    this.duoMeetupCelebrated = false;
    this.duoRouteTarget = null;
    this._lastDuoRouteAt = 0;
    this.ar.clearDuoMeetup();

    // Instant 0ms offline solo detour — cycle straight to the next offline chapter ahead of you!
    const isOffline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      this.duo.status === 'offline';
    if (isOffline) {
      this._soloChapterIdx += 1;
      this.spawnDemoTrail({ auto: false, silent: true });
      this.showToast(`New offline trail: ${this._activeChapterName}!`);
      return;
    }

    const res = await this.duo.detourToNearest({
      lat: curPos.lat,
      lng: curPos.lng,
      hasGps: this.sensors.hasRealGps,
      heading: this.sensors.heading,
      steps: this.sensors.steps,
      orbs: this.activeIndex,
      totalOrbs: this.waypoints.length,
    });

    const nextNum = this._getTotalSquadSize() + 1;
    if (res.rateLimited) {
      this.showToast('Easy there! Wait a few seconds before detouring again.');
      return;
    }
    if (res.found && res.candidate) {
      this.showToast(`DETOUR! Proposing a nearby Public Golden Beacon with ${res.candidate.name}…`);
      return;
    }

    // No closer live Bibo immediately waiting — re-anchor a fresh trail right at your current spot
    // while continuing to scan for the nearest live Bibo from where you are right now!
    this.spawnDemoTrail({ auto: false, silent: true });
    if (res.offline) {
      this.showToast('DETOUR! Fresh Bibo trail dropped at your current location!');
    } else if (res.prevName) {
      this.showToast(
        `DETOUR! Left ${res.prevName} — finding nearest Bibo #${nextNum} from here…`
      );
    } else {
      this.showToast(`DETOUR! Scanning for the nearest Bibo #${nextNum} from where you are…`);
    }
  }

  /**
   * User tapped "Blocked" — places an AR obstacle marker ~14m ahead and computes a detour!
   */
  async markPathBlockedAndReroute() {
    if (this.waypoints.length === 0 || this.activeIndex >= this.waypoints.length) {
      this.showToast('Start a trail first to reroute around obstacles');
      return;
    }
    if (this.isRouting) return;

    const pos = this.sensors.position;
    const nextWp = this.waypoints[this.activeIndex];
    const brg = bearingDeg(pos, nextWp);
    const rad = (brg * Math.PI) / 180;
    const distAhead = Math.min(16, Math.max(8, haversineDistance(pos, nextWp) * 0.6));
    const obstaclePos = offsetLatLng(pos, Math.sin(rad) * distAhead, Math.cos(rad) * distAhead);

    this.obstacles.push(obstaclePos);
    playRerouteChime();
    this.showToast('Calculating detour…');
    const routeVer = ++this._routeVersion;
    this.isRouting = true;

    try {
      const dest = { ...this.waypoints[this.waypoints.length - 1] };
      const detour = await fetchDetourRoute(pos, dest, obstaclePos, this.obstacles.slice(0, -1));
      if (routeVer !== this._routeVersion || this.waypoints.length === 0) return;
      if (!detour.ok || !detour.coordinates || detour.coordinates.length === 0) {
        this.showToast('Could not calculate a safe walking detour right now.');
        return;
      }
      const dense = densifyRoute(detour.coordinates, 18);
      if (dense.length > 1 && haversineDistance(pos, dense[0]) < 8) {
        dense.shift();
      }
      if (dense.length > 0) {
        dense[dense.length - 1].label = dest.label || 'Destination';
        dense[dense.length - 1].isMilestone = true;
      }
      if (this.activeIndex > 0) {
        this._collectedOrbOffset += this.activeIndex;
      }
      this.waypoints = dense;
      this.activeIndex = 0;
      this.showToast('Detour ready');
    } finally {
      if (routeVer === this._routeVersion) {
        this.isRouting = false;
      }
    }
  }

  async _checkAutoReroute(pos) {
    if (
      this.plannerMode !== 'route' ||
      this.isRouting ||
      this.waypoints.length < 2 ||
      this.activeIndex >= this.waypoints.length
    ) {
      this._offRouteStreak = 0;
      return;
    }
    // Never auto-reroute on stale/dropped GPS or coarse cell-tower fixes!
    if (
      !this.sensors.hasRealGps ||
      (this.sensors.gpsAccuracy !== null && this.sensors.gpsAccuracy > 30)
    ) {
      this._offRouteStreak = 0;
      return;
    }

    const now = Date.now();
    if (now - this.lastAutoRerouteAt < AUTO_REROUTE_COOLDOWN_MS) return;
    if (now - this._lastOffRouteCheckAt < 1500) return;
    this._lastOffRouteCheckAt = now;

    // Include the previous waypoint (activeIndex - 1) so the segment the player is CURRENTLY
    // walking along (prev orb -> next orb) is NEVER falsely treated as off-route!
    const startIdx = Math.max(0, this.activeIndex - 1);
    const activeSegment = this.waypoints.slice(startIdx);
    const offDist = distanceToPolyline(pos, activeSegment);

    if (offDist > OFF_ROUTE_THRESHOLD_METERS) {
      this._offRouteStreak += 1;
      // Require 2 consecutive off-route readings so a single GPS jitter spike never reroutes
      if (this._offRouteStreak >= 2) {
        this._offRouteStreak = 0;
        this.lastAutoRerouteAt = now;
        playRerouteChime();
        this.showToast('Off-trail detected — recalculating walking route…');
        await this._rebuildTrail({ preserveExistingOnError: true, preserveProgress: true });
      }
    } else {
      this._offRouteStreak = 0;
    }
  }

  _checkSharedTrailHash() {
    const shared = decodeTrailFromHash(window.location.hash);
    if (!shared) return;
    this.plannerMode = shared.mode;
    this.rawCheckpoints = shared.checkpoints;
    // Start simulator near first shared checkpoint if user chooses Demo
    if (shared.checkpoints[0]) {
      const startNearby = offsetLatLng(shared.checkpoints[0], -15, -18);
      this.sensors.setSimPosition(startNearby.lat, startNearby.lng);
    }
    this._rebuildTrail();
  }

  _onSensorUpdate(meta = null) {
    // If matched at a Public Golden Beacon and our GPS just locked, route Orange Bibo to the Golden Beacon!
    if (this.sensors.hasRealGps && this.duo.status === 'matched' && this.duo.beacon) {
      this._routeToGoldenBeacon(this.duo.beacon);
      if (
        !this.duoMeetupCelebrated &&
        !this._promptedQrAtBeacon &&
        this.duo.isAtBeacon() &&
        this.duo.partner &&
        this.duo.partner.arrivedAtBeacon
      ) {
        this._promptedQrAtBeacon = true;
        playBeaconChord();
        this.showToast(
          `Both Bibos at ⭐ ${this.duo.beacon.name}! Scan QR or enter code to confirm meetup!`
        );
        this._openSafetyModal();
      }
    }

    // Align auto-spawned starter trail ONCE when true compass North first calibrates:
    // Rotate ONLY by the North-frame calibration delta (never pull Bibo to wherever the user turned!).
    if (
      this.sensors.hasCompass &&
      this.isAutoStarterQuest &&
      !this.realignedStarterToHeading &&
      this.activeIndex === 0 &&
      !this.duoRouteTarget
    ) {
      this.realignedStarterToHeading = true;
      const origin = this._starterOrigin || {
        lat: this.sensors.position.lat,
        lng: this.sensors.position.lng,
      };
      this._starterOrigin = origin;

      // Determine pure North-calibration jump (not user's physical turn!)
      let deltaDeg = null;
      if (this.ar.isXRActive && this.ar.xrLastEffectiveHeading !== null) {
        deltaDeg = angleDeltaDeg(this.ar.xrLastEffectiveHeading, this.sensors.heading);
      } else if (meta && meta.type === 'compass-lock' && typeof meta.headingDeltaDeg === 'number') {
        deltaDeg = meta.headingDeltaDeg;
      }

      if (typeof this._starterHeading === 'number' && deltaDeg !== null) {
        this._starterHeading = ((this._starterHeading + deltaDeg) % 360 + 360) % 360;
        this.rawCheckpoints = buildDemoTrail(origin, this._soloChapterIdx, this._starterHeading);
        this.waypoints = densifyRoute(this.rawCheckpoints, 16);
        this.ar.rotateTrailBuddyAroundOrigin(origin, deltaDeg, this.waypoints);
        if (!this.ar.isXRActive && this.vio) {
          this.vio.rotateAccumulatedOffset(deltaDeg);
        }
      } else {
        // Compass arrived before any prior orientation existed -> spawn cleanly straight ahead
        const faceHeading =
          this.ar.isXRActive && this.ar.xrLastEffectiveHeading !== null
            ? this.ar.xrLastEffectiveHeading
            : this.sensors.heading;
        this._starterHeading = faceHeading;
        this.rawCheckpoints = buildDemoTrail(origin, this._soloChapterIdx, faceHeading);
        this.waypoints = densifyRoute(this.rawCheckpoints, 16);
        this.ar.resetTrailBuddy();
      }
    }

    // Relocate the auto-spawned starter trail onto the player's first real GPS fix
    // WITHOUT rotating the trail to the current phone heading or resetting Bibo!
    if (
      this.sensors.hasRealGps &&
      this.isAutoStarterQuest &&
      !this.reanchoredStarterToGps &&
      this.activeIndex === 0 &&
      !this.duoRouteTarget
    ) {
      this.reanchoredStarterToGps = true;
      const lockedHeading =
        typeof this._starterHeading === 'number'
          ? this._starterHeading
          : this.ar.isXRActive && this.ar.xrLastEffectiveHeading !== null
            ? this.ar.xrLastEffectiveHeading
            : this.sensors.heading;
      const oldOrigin = this._starterOrigin;
      const newOrigin = { lat: this.sensors.position.lat, lng: this.sensors.position.lng };
      this._starterOrigin = newOrigin;
      this.rawCheckpoints = buildDemoTrail(newOrigin, this._soloChapterIdx, lockedHeading);
      this.waypoints = densifyRoute(this.rawCheckpoints, 16);
      if (oldOrigin) {
        this.ar.relocateOriginForFirstGpsFix(oldOrigin, newOrigin, this.waypoints);
      } else {
        this.ar.xrAnchorGps = null;
        this.ar.camAnchorGps = null;
        this.vio.resetOriginOnly();
        this.ar.resetTrailBuddy();
      }
    }
  }

  _updateTrailReadout(title, distance, collected, total) {
    const { cueTitle, nextDist, orbCount, progressFill } = this.dom;
    setHudText(cueTitle, title);
    setHudText(nextDist, distance);
    setHudText(orbCount, `${collected}/${total}`);
    const width = total ? Math.round(100 * (collected / total)) + '%' : '0%';
    if (progressFill.style.width !== width) progressFill.style.width = width;
  }

  _updateGameplayAndHUD() {
    const pos =
      (this.ar.isXRActive && this.ar.xrLastEffectivePos) ||
      this.ar.camLastEffectivePos ||
      this.sensors.position;
    const heading =
      this.ar.isXRActive && this.ar.xrLastEffectiveHeading !== null
        ? this.ar.xrLastEffectiveHeading
        : this.sensors.heading;

    // Live step counter with subtle bounce on increment — only credit persistent rewards with real GPS!
    const steps = this.sensors.steps;
    if (steps > this._syncedSteps) {
      const delta = steps - this._syncedSteps;
      this._syncedSteps = steps;
      if (this.sensors.hasRealGps) {
        addProgress({ steps: delta });
        this._checkSoloMilestonesAndPassport({ stepsNow: steps });
      }
    }
    if (steps !== this._lastDisplayedSteps) {
      const grew = this._lastDisplayedSteps >= 0 && steps > this._lastDisplayedSteps;
      this._lastDisplayedSteps = steps;
      this.dom.stepCount.textContent = steps.toLocaleString();
      if (grew) this._popPill(this.dom.stepPill);
    }

    const { cueIcon, offscreenCue } = this.dom;
    if (this.waypoints.length === 0 || this.activeIndex >= this.waypoints.length) {
      if (cueIcon.className !== 'cue-icon') cueIcon.className = 'cue-icon';
      if (!offscreenCue.classList.contains('hidden')) offscreenCue.classList.add('hidden');
      if (this.waypoints.length === 0) {
        setHudText(cueIcon, this._pendingRouteRetry ? '↻' : '◆');
        this._updateTrailReadout(this._pendingRouteRetry ? 'RETRYING ROUTE…' : 'TAP TRAIL', '', 0, 0);
      } else {
        const total = this._collectedOrbOffset + this.waypoints.length;
        setHudText(cueIcon, '★');
        this._updateTrailReadout('CLEARED', '0 m', total, total);
      }
      return;
    }

    const nextWp = this.waypoints[this.activeIndex];
    const distToNext = haversineDistance(pos, nextWp);

    // Check geofence orb collection — strictly require valid live GPS so GPS-denied sessions cannot farm rewards!
    if (distToNext <= COLLECT_RADIUS_METERS && this.sensors.hasRealGps) {
      const burstOrigin =
        this.ar.isXRActive && this.ar.xrAnchorGps ? this.ar.xrAnchorGps : pos;
      const enu = latLngToLocalENU(burstOrigin, nextWp);
      const isFinal = this.activeIndex === this.waypoints.length - 1;
      this.ar.spawnCollectionBurst(enu.east, enu.north, isFinal ? 0xf4b400 : 0xff4d1a);
      this.ar.triggerBuddyCelebrate();

      this.activeIndex++;
      addProgress({ orbs: 1 });
      this._saveActiveTrail();
      if (this._runSession) {
        this._runSession.orbs += 1;
        this._flushRunTelemetry();
      }
      this._popPill(this.dom.orbPill);

      const nowMs = Date.now();
      if (this._lastOrbAt && nowMs - this._lastOrbAt <= 65000) {
        this._orbStreak += 1;
      } else {
        this._orbStreak = 1;
      }
      this._lastOrbAt = nowMs;

      if (isFinal) {
        const partner = this.duo.status === 'matched' ? this.duo.partner : null;
        if (partner && this.duo.beacon && this.duo.isAtBeacon()) {
          playBeaconChord();
          if (partner.arrivedAtBeacon) {
            this.showToast(
              `You & ${partner.name} reached ⭐ ${this.duo.beacon.name}! Scan QR or enter code to verify meetup!`
            );
            this._openSafetyModal();
          } else {
            this.showToast(
              `Reached ⭐ ${this.duo.beacon.name}! Waiting for ${partner.name} (${partner.distanceBand || 'on the way'})…`
            );
          }
        } else {
          playVictoryFanfare();
          this._spawnMeetupHudConfetti();
          if (partner && this.duo.beacon) {
            this._routeToGoldenBeacon(this.duo.beacon, { force: true });
          } else {
            this._clearSavedTrail();
            const clearedChapter = this._activeChapterName;
            addProgress({ quests: 1 });
            if (this._runSession) {
              this._runSession.quests += 1;
              this._flushRunTelemetry();
            }
            this._soloChapterIdx += 1;
            const nextChapter =
              SOLO_CHAPTERS[this._soloChapterIdx % SOLO_CHAPTERS.length].name;
            this._activeChapterName = nextChapter;
            this._checkSoloMilestonesAndPassport();
            if (!this.victoryShown) {
              this._showVictoryCard({
                isDuo: false,
                orbs: this._collectedOrbOffset + this.waypoints.length,
                label: nextWp.label || '',
                chapterName: clearedChapter,
                nextChapterName: nextChapter,
              });
            }
          }
        }
        return;
      } else {
        playBreadcrumbChime();
        this._checkSoloMilestonesAndPassport();
        const streakTag = this._orbStreak >= 2 ? ` · STREAK ×${this._orbStreak}!` : '';
        const label = nextWp.label
          ? `${nextWp.label} reached${streakTag}`
          : `+1 ORB (${this.activeIndex}/${this.waypoints.length})${streakTag}`;
        this.showToast(label);
      }
    }

    // Check off-route auto-rerouting in walking-route mode
    this._checkAutoReroute(pos);

    const activeWp = this.waypoints[this.activeIndex];
    if (!activeWp) return;

    const dNext = haversineDistance(pos, activeWp);
    const targetBearing = bearingDeg(pos, activeWp);
    const relAngle = angleDeltaDeg(heading, targetBearing);
    const cue = getTurnCue(relAngle);

    const hasAnchorPos = this.sensors.hasRealGps || this.sensors.hasLastKnownPos;
    const absAngle = Math.abs(relAngle);
    const cueClass = !hasAnchorPos ? 'cue-icon'
      : absAngle <= 22 ? 'cue-icon cue-ahead'
      : absAngle <= 58 ? 'cue-icon cue-bear' : 'cue-icon cue-turn';
    if (cueIcon.className !== cueClass) cueIcon.className = cueClass;
    if (hasAnchorPos) {
      if (typeof this._cueArrowAngle !== 'number') {
        this._cueArrowAngle = relAngle;
      } else {
        const curMod = ((this._cueArrowAngle % 360) + 540) % 360 - 180;
        let delta = relAngle - curMod;
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;
        this._cueArrowAngle += delta;
      }
      let arrowGlyph = cueIcon.firstElementChild;
      if (!arrowGlyph) {
        cueIcon.textContent = '';
        arrowGlyph = document.createElement('span');
        arrowGlyph.className = 'cue-arrow-glyph';
        arrowGlyph.textContent = '▲';
        cueIcon.appendChild(arrowGlyph);
      }
      const rotation = `rotate(${Math.round(this._cueArrowAngle)}deg)`;
      if (arrowGlyph.style.transform !== rotation) arrowGlyph.style.transform = rotation;
    } else {
      setHudText(cueIcon, '📡');
    }
    const title = this.sensors.hasRealGps
      ? cue.label
      : this.sensors.gpsPermissionRevoked
        ? 'ENABLE GPS'
        : this.sensors.hasLastKnownPos
          ? 'GPS RECONNECTING'
          : 'WAITING FOR GPS';
    this._updateTrailReadout(
      title,
      hasAnchorPos ? formatDistance(dNext) : '—',
      this._collectedOrbOffset + this.activeIndex,
      this._collectedOrbOffset + this.waypoints.length
    );

    // Preserve the original hysteresis without rewriting the animated cue every frame.
    const wasVisible = !offscreenCue.classList.contains('hidden');
    if (hasAnchorPos && absAngle > (wasVisible ? 20 : 24)) {
      const direction = absAngle > 135 ? 'uturn' : relAngle < 0 ? 'left' : 'right';
      const classes = 'offscreen-cue ' + direction + (absAngle <= 58 ? ' bear' : '');
      if (offscreenCue.className !== classes) {
        offscreenCue.className = classes;
        offscreenCue.setAttribute('aria-label', direction === 'uturn' ? 'Turn around' : 'Turn ' + direction);
      }
    } else if (wasVisible) {
      offscreenCue.classList.add('hidden');
    }
  }

  showToast(message) {
    this.dom.toast.textContent = message;
    this.dom.toast.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.dom.toast.classList.add('hidden');
    }, 3200);
  }

  _startLoop() {
    this.ar.startLoop((now, xrFrame) => {
      const frameStart = performance.now();
      const dt = Math.min((now - this._lastFrameTime) / 1000, 0.1);
      this._lastFrameTime = now;

      if (this._crumpleStepFn) {
        this._crumpleStepFn(now);
      }

      // In Standard Camera Mode (iOS Safari, non-ARCore Android, or YOLO mode),
      // run Gyro-Guided Ground-Plane VIO so physical phone translation keeps Bibo anchored in space!
      // Pause camera readback during the brief poster-crumple reveal so every frame stays locked at 60fps.
      let vioState = null;
      let trackingMs = null;
      if (!xrFrame && this.sensors.cameraActive && !this._isCrumpling) {
        if (this.sensors.hasOrientation && this.sensors.cameraQuaternion) {
          if (this._loadKlt) {
            this._loadKlt = false;
            void this.vio.enableWasm();
          }
          const previousSample = this.vio.prevAt;
          vioState = this.vio.update(
            this.dom.video,
            this.sensors.cameraQuaternion,
            this.ar.camera.fov,
            1.65
          );
          if (this._profileFrame && this.vio.prevAt !== previousSample) {
            trackingMs = performance.now() - frameStart;
          }
        } else {
          const flow = this.opticalFlow.sample(this.dom.video, this.ar.camera.fov);
          if (!flow.skipped) {
            this.sensors.applyOpticalFlow(
              flow.deltaYawDeg,
              flow.deltaPitchDeg,
              flow.confidence
            );
          }
        }
      } else if (xrFrame && this.vio.hasPrev) {
        this.vio.reset();
      }

      // Keep Duo Matchmaker synced with latest position, steps, and orbs
      if (this.duo.status !== 'offline') {
        const curPos =
          (this.ar.isXRActive && this.ar.xrLastEffectivePos) ||
          this.ar.camLastEffectivePos ||
          this.sensors.position;
        this.duo.updateMyState({
          lat: curPos.lat,
          lng: curPos.lng,
          hasGps: this.sensors.hasRealGps,
          accuracy: this.sensors.gpsAccuracy,
          heading: this.sensors.heading,
          steps: this.sensors.steps,
          orbs: this.activeIndex,
          totalOrbs: this.waypoints.length,
        });
      }

      // Frame-drop-free YOLO obstacle radar (runs off-main-thread in Web Worker)
      const yoloActive = !xrFrame && this.sensors.cameraActive && this.yolo.enabled;
      const yoloGuidance = yoloActive
        ? this.yolo.tick(this.dom.video)
        : (this.yolo.clearOverlay(), null);
      this._syncYoloAlertUI(yoloGuidance);

      // Render AR scene first so WebXR 6DoF pose & ground-lock (or VIO 6DoF) are fresh for HUD
      this.ar.render({
        playerPos: this.sensors.position,
        headingDeg: this.sensors.heading,
        hasCompass: this.sensors.hasCompass,
        gpsFixAt: this.sensors.hasRealGps ? this.sensors.lastValidGpsAt : 0,
        pitchDeg: this.sensors.pitch,
        rollDeg: this.sensors.roll,
        cameraQuat: this.sensors.cameraQuaternion,
        vioState,
        onVioReanchor: () => this.vio.resetOriginOnly(),
        waypoints: this.waypoints,
        activeIndex: this.activeIndex,
        obstacles: this.obstacles,
        cameraFeedActive: this.sensors.cameraActive,
        obstacleNudgeDeg: yoloGuidance ? yoloGuidance.nudgeDeg : 0,
        obstacleStatus: yoloGuidance ? yoloGuidance.status : 'clear',
        duoPartner: this.duo.status === 'matched' ? this.duo.partner : null,
        duoMode: this.duo.mode,
        goldenBeacon: this.duo.status === 'matched' ? this.duo.beacon : null,
        squadFollowers: this._getAllSquadFollowers(),
        xrFrame,
      });

      if (this.ar.isXRActive && this.ar.xrGroundLocked && !this._notifiedGroundLock) {
        this._notifiedGroundLock = true;
        this.showToast('Ground locked in AR');
      }

      this._updateGameplayAndHUD();

      this.yolo.recordFrameSample(performance.now() - frameStart, now);
      if (this._profileFrame) {
        const mode = xrFrame ? 'XR' : vioState ? this.vio.backend : this.sensors.cameraActive ? 'Flow' : 'Idle';
        this._profileFrame(now, mode, trackingMs);
      } else {
        this._updatePerfHUD(now);
      }
    });
  }

  _updatePerfHUD(now) {
    if (!this.dom.perfStatsBar || now - this._lastPerfUiAt < 500) return;
    this._lastPerfUiAt = now;

    const s = this.yolo.getPerfStats(now);
    if (this.dom.perfTrack) {
      const m = this.ar.trackingMode;
      const lbl =
        m === 'xr-anchor'
          ? 'XR+'
          : m === 'xr-6dof'
            ? 'XR'
            : m === 'vio-6dof'
              ? 'VIO'
              : '3DoF';
      this.dom.perfTrack.textContent = lbl;
      this.dom.perfTrack.classList.toggle('warn', m === 'cam-3dof');
      this.dom.perfTrack.classList.remove('bad');
    }
    if (this.dom.perfFps) {
      this.dom.perfFps.textContent = s.fps > 0 ? String(s.fps) : '--';
      this.dom.perfFps.classList.toggle('bad', s.fps > 0 && s.fps < 28);
      this.dom.perfFps.classList.toggle('warn', s.fps >= 28 && s.fps < 48);
    }
    if (this.dom.perfCpu) {
      this.dom.perfCpu.textContent = `${s.cpuPct}%`;
      this.dom.perfCpu.classList.toggle('bad', s.cpuPct > 75);
      this.dom.perfCpu.classList.toggle('warn', s.cpuPct >= 45 && s.cpuPct <= 75);
    }
    if (this.dom.perfRam && this.dom.perfRamKey) {
      if (s.ramMeasured && s.ramMb > 0) {
        this.dom.perfRamKey.textContent = 'RAM';
        this.dom.perfRam.textContent = `${s.ramMb}MB`;
      } else if (s.modelMb > 0) {
        this.dom.perfRamKey.textContent = 'MOD';
        this.dom.perfRam.textContent = `${s.modelMb}MB`;
      } else {
        this.dom.perfRamKey.textContent = 'RAM';
        this.dom.perfRam.textContent = '—';
      }
    }
    if (this.dom.perfInferWrap && this.dom.perfMs) {
      const showInfer = this.yolo.enabled && !this.yolo.loading;
      this.dom.perfInferWrap.classList.toggle('hidden', !showInfer);
      if (showInfer) {
        this.dom.perfMs.textContent =
          s.latencyMs > 0 ? `${s.latencyMs}ms` : '…';
      }
    }
  }

  _syncYoloModelBar() {
    const bar = this.dom.yoloModelBar;
    if (!bar) return;
    const visible = this.yolo.enabled || this.yolo.loading || Boolean(this._switchingYoloModelId);
    bar.classList.toggle('hidden', !visible);
    if (!visible) return;

    const chips = bar.querySelectorAll('.yolo-model-chip[data-model]');
    for (let i = 0; i < chips.length; i++) {
      const chip = chips[i];
      const id = chip.getAttribute('data-model');
      const isLoadingThis =
        (this._switchingYoloModelId && id === this._switchingYoloModelId) ||
        (this.yolo.loading && !this._switchingYoloModelId && id === this.yolo.modelId);
      const isActive = !isLoadingThis && id === this.yolo.modelId && this.yolo.enabled;
      chip.classList.toggle('loading', Boolean(isLoadingThis));
      chip.classList.toggle('active', Boolean(isActive));
      chip.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }
  }

  async _switchYoloModel(modelId) {
    unlockAudio();
    if (this.yolo.loading) return;
    const spec = YOLO_MODELS.find((m) => m.id === modelId);
    if (!spec) return;
    if (this.yolo.enabled && this.yolo.isReady && this.yolo.modelId === modelId) return;

    try {
      localStorage.setItem(YOLO_MODEL_STORAGE_KEY, modelId);
    } catch {
      // ignore storage errors
    }

    this._switchingYoloModelId = modelId;
    this._syncYoloModelBar();
    this._setYoloButtonState('loading', 'LOAD …');

    try {
      await this.yolo.switchModel(modelId, (msg, pct) => {
        const shortLbl =
          typeof pct === 'number' && pct > 0 && pct < 100
            ? `${pct}%`
            : 'LOAD …';
        this._setYoloButtonState('loading', shortLbl);
      });

      this._switchingYoloModelId = null;
      if (this.ar.isXRActive || !this.sensors.cameraActive) {
        this._setYoloButtonState('off', 'YOLO');
        this._syncYoloModelBar();
        return;
      }

      this.yolo.setEnabled(true);
      this._yoloWanted = true;
      this._setYoloButtonState('active', 'YOLO ON');
      this._syncYoloModelBar();
      const mb =
        this.yolo.modelByteSize > 0
          ? `${(this.yolo.modelByteSize / 1048576).toFixed(1)} MB`
          : spec.sizeLabel;
      this.showToast(`Switched to ${spec.shortName} (${mb} · ${spec.tag})`);
    } catch (err) {
      console.warn('[bibo.run] YOLO model switch failed:', err);
      this._switchingYoloModelId = null;
      this.yolo.setEnabled(false);
      this._setYoloButtonState('off', 'YOLO');
      this._syncYoloModelBar();
      this.showToast(`Could not load ${spec.shortName} — check connection and retry.`);
    }
  }

  _setYoloButtonState(state, label = 'YOLO') {
    const btn = this.dom.btnYoloRadar;
    const lbl = this.dom.yoloRadarLabel;
    if (btn) {
      btn.classList.toggle('loading', state === 'loading');
      btn.classList.toggle('active', state === 'active');
      btn.setAttribute('aria-pressed', state === 'active' ? 'true' : 'false');
    }
    if (lbl) {
      lbl.textContent = label;
    }
  }

  _syncYoloAlertUI(guidance) {
    const el = this.dom.yoloAlertPill;
    if (!el) return;
    const status = (this.yolo.enabled && guidance && guidance.status) || 'clear';
    const text = (this.yolo.enabled && guidance && guidance.message) || '';
    if (status === this._lastYoloAlertStatus && text === this._lastYoloAlertText) return;

    this._lastYoloAlertStatus = status;
    this._lastYoloAlertText = text;
    if (!text || status === 'clear') {
      el.classList.add('hidden');
      el.classList.remove('stop');
      el.textContent = '';
    } else {
      el.textContent = text;
      el.classList.toggle('stop', status === 'stop');
      el.classList.remove('hidden');
    }
  }

  async _enableYoloRadar({ silent = false } = {}) {
    if (this.yolo.loading) return;

    // WebXR (ARCore) owns the camera exclusively — seamlessly switch to Standard Camera Mode on tap!
    if (this.ar.isXRActive) {
      this._yoloWanted = true;
      try {
        localStorage.setItem(YOLO_PREF_STORAGE_KEY, '1');
      } catch {
        // ignore storage errors
      }
      this._setYoloButtonState('loading', 'CAM …');
      if (!silent) {
        this.showToast('Switching to Camera Mode for YOLO radar…');
      }
      await this.ar.stopWebXR();
      return;
    }

    if (!this.sensors.cameraActive) {
      const ok = await this.sensors.startCamera();
      if (ok) {
        this.dom.video.classList.add('active');
        this.yolo.resize();
      } else {
        if (!silent) {
          this.showToast('Camera feed unavailable — allow camera access for YOLO radar.');
        }
        return;
      }
    }

    try {
      if (!this.yolo.isReady) {
        this._setYoloButtonState('loading', 'LOAD …');
        this._syncYoloModelBar();
        await this.yolo.load((msg, pct) => {
          const shortLbl =
            typeof pct === 'number' && pct > 0 && pct < 100
              ? `${pct}%`
              : 'LOAD …';
          this._setYoloButtonState('loading', shortLbl);
        });
      }

      if (this.ar.isXRActive || !this.sensors.cameraActive) {
        this._setYoloButtonState('off', 'YOLO');
        this._syncYoloModelBar();
        return;
      }

      this.yolo.setEnabled(true);
      this._yoloWanted = true;
      try {
        localStorage.setItem(YOLO_PREF_STORAGE_KEY, '1');
      } catch {
        // ignore storage errors
      }
      this._setYoloButtonState('active', 'YOLO ON');
      this._syncYoloModelBar();
      if (!silent) {
        const modeTag = this.yolo.backend === 'webgpu' ? 'WebGPU Worker' : 'WASM Worker';
        const mb =
          this.yolo.modelByteSize > 0
            ? ` · ${(this.yolo.modelByteSize / 1048576).toFixed(1)} MB`
            : '';
        this.showToast(`${this.yolo.modelName} ON (${modeTag}${mb} · ${this.yolo.inputSize}px)`);
      }
    } catch (err) {
      console.warn('[bibo.run] YOLO radar load failed:', err);
      this.yolo.setEnabled(false);
      this._setYoloButtonState('off', 'YOLO');
      this._syncYoloModelBar();
      if (!silent) {
        this.showToast('Could not load YOLO model — check connection and try again.');
      }
    }
  }

  async _toggleYoloRadar() {
    unlockAudio();
    if (this.yolo.loading) return;

    if (this.yolo.enabled) {
      this.yolo.setEnabled(false);
      this._yoloWanted = false;
      try {
        localStorage.setItem(YOLO_PREF_STORAGE_KEY, '0');
      } catch {
        // ignore
      }
      this._setYoloButtonState('off', 'YOLO');
      this._syncYoloModelBar();
      this._syncYoloAlertUI(this.yolo.guidance);

      // Re-enter native WebXR 6DoF when YOLO is turned off on ARCore-capable Android Chrome!
      if (this.xrSupported && !this.ar.isXRActive) {
        this.sensors.stopCamera();
        this.dom.video.classList.remove('active');
        this.vio.reset();
        const xrOk = await this.ar.startWebXR(this.dom.xrOverlay, () => this._onWebXREnd());
        if (xrOk) {
          document.documentElement.classList.add('xr-active');
          document.body.classList.add('xr-active');
          this._notifiedGroundLock = false;
          this.showToast('YOLO OFF · Back in WebXR 6DoF AR');
          return;
        }
        const camOk = await this.sensors.startCamera();
        if (camOk) this.dom.video.classList.add('active');
      }
      this.showToast('YOLO obstacle radar OFF');
      return;
    }

    await this._enableYoloRadar({ silent: false });
  }

  async _snapAndShareInRun() {
    if (this._uploadingSnapshot) return;
    this._uploadingSnapshot = true;
    unlockAudio();

    const btn = this.dom.btnSnapPostcard;
    if (btn) {
      btn.disabled = true;
      btn.classList.add('snapping');
    }

    // Subtle shutter flash without opening any modal window
    const flash = document.createElement('div');
    flash.className = 'snap-flash';
    document.body.appendChild(flash);
    setTimeout(() => flash.remove(), 300);

    try {
      const snap = await captureCompressedSnapshot({
        video: this.dom.video,
        arCanvas: this.dom.canvas,
        arRenderer: this.ar,
        steps: Math.max(0, Math.round(this.sensors.steps || 0)),
        orbs: this.activeIndex || 0,
        requireCamera: true,
      });
      const kb = Math.max(1, Math.round(snap.bytes / 1024));
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        downloadSnapshot(snap.blob);
        addProgress({ snaps: 1 });
        playBreadcrumbChime();
        this.showToast(`Offline — saved Bibo snap (${kb} KB) to your device!`);
        return;
      }
      try {
        await uploadOptInSnapshot({
          blob: snap.blob,
          supabaseClient: this.duo?.client || null,
          accessToken: this.duo?.accessToken || null,
        });
        addProgress({ snaps: 1 });
        playBreadcrumbChime();
        this.showToast(`Shared Bibo snap! (${kb} KB)`);
      } catch (uploadErr) {
        console.warn('[bibo.run] Upload failed, saving snap locally:', uploadErr);
        downloadSnapshot(snap.blob);
        addProgress({ snaps: 1 });
        playBreadcrumbChime();
        this.showToast(`Saved Bibo snap locally (${kb} KB) — network unavailable.`);
      }
    } catch (err) {
      console.warn('[bibo.run] In-run snap share failed:', err);
      if (err && err.code === 'NO_CAMERA_FRAME') {
        this.showToast('Live camera frame unavailable — no snap was uploaded.');
      } else {
        this.showToast('Could not share Bibo snap right now.');
      }
    } finally {
      this._uploadingSnapshot = false;
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('snapping');
      }
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  try {
    window.__trailApp = new TrailApp();
  } catch (err) {
    console.error('[bibo.run] Startup error:', err);
    const toast = document.getElementById('toast');
    if (toast) {
      toast.textContent = `Startup error: ${err.message || err}`;
      toast.classList.remove('hidden');
    }
  }
});
