// Three.js 3D AR Overlay Renderer
// Renders glowing trail chevrons, floating collectible waypoint orbs,
// a destination light-pillar beacon, a HUD-anchored 3D directional arrow,
// obstacle hazard rings, and pickup particle bursts in ENU world coordinates.

import * as THREE from 'three';
import { haversineDistance, latLngToLocalENU, offsetLatLng } from './geo.js?v=48';
import { loadBiboSpriteSets } from './bibo-sprites.js?v=26';
import { loadSkyCreatureSprites } from './sky-creatures.js?v=3';
import { createHandInkedPropTextures } from './bibo-props-2d.js?v=29';
import {
  drawAccessoryArtwork,
  getAnimatedSpriteSet,
  getItemById,
  loadMarketArtwork,
  loadProfile,
} from './wardrobe.js?v=49';

const DEG2RAD = Math.PI / 180;
const EYE_HEIGHT = 1.65; // meters

export class ARRenderer {
  constructor(canvas) {
    this.canvas = canvas;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      64,
      window.innerWidth / window.innerHeight,
      0.1,
      650
    );
    this.camera.rotation.order = 'YXZ';
    this.camera.position.set(0, EYE_HEIGHT, 0);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.xr.enabled = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);

    // WebXR ground-locking & 6DoF state (Android Chrome progressive upgrade)
    this.xrSession = null;
    this.xrRefSpace = null;
    this.xrViewerSpace = null;
    this.xrHitTestSource = null;
    this.xrFloorAnchor = null;
    this._xrCreatingAnchor = false;
    this._xrAnchorOffsetX = 0;
    this._xrAnchorOffsetZ = 0;
    this._xrUsingLocalFloor = false;
    this.xrGlBinding = null;
    this._pendingSnapRequest = null;
    this._camBlitProg = null;
    this.xrGroundLocked = false;
    this.xrGroundY = -EYE_HEIGHT;
    this.xrNorthOffsetRad = null;
    this._xrNorthLockedWithCompass = false;
    this.xrAnchorPos = null;
    this.xrAnchorGps = null;
    this.xrLastEffectiveHeading = null;
    this.xrLastEffectivePos = null;
    this.xrLastPitchDeg = null;
    // Standard Camera VIO 6DoF anchor state (iOS Safari + non-WebXR Android + YOLO mode)
    this.camAnchorGps = null;
    this.camLastEffectivePos = null;
    this._lastAppliedGpsFixAt = 0;
    this.trackingMode = 'cam-3dof'; // 'xr-anchor' | 'xr-6dof' | 'vio-6dof' | 'cam-3dof'
    this._xrTmpPos = new THREE.Vector3();
    this._xrTmpQuat = new THREE.Quaternion();
    this._xrTmpScale = new THREE.Vector3();
    this._xrTmpFwd = new THREE.Vector3();
    this._xrTmpHitMat = new THREE.Matrix4();
    this._xrTmpHitPos = new THREE.Vector3();
    this._xrTmpHitUp = new THREE.Vector3();
    this._xrGroundLockTimer = 0;

    // Lighting for 3D crystals & arrows
    const hemi = new THREE.HemisphereLight(0xfff4d6, 0x1d2b22, 1.45);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 1.1);
    dir.position.set(8, 22, 10);
    this.scene.add(dir);

    // World groups
    this.worldGroup = new THREE.Group();
    this.scene.add(this.worldGroup);

    this.simBackdrop = this._createSimBackdrop();
    this.scene.add(this.simBackdrop);

    // Hand-inked 2.5D Paper-Bibo prop textures (generated instantly on 2D canvas, zero download!)
    this.propTex = createHandInkedPropTextures();

    // Reusable 2.5D planes (orbs, inked ground rings, flat inked trail arrows)
    this.orbPlaneGeo = new THREE.PlaneGeometry(1.5, 1.5);
    this.ringPlaneGeo = new THREE.PlaneGeometry(2.15, 2.15);
    this.ringPlaneGeo.rotateX(-Math.PI / 2);

    this.chevronGeo = new THREE.PlaneGeometry(1.75, 1.95);
    this.chevronGeo.rotateX(-Math.PI / 2);
    this.arrowMesh = this._createGuideArrow();
    this.scene.add(this.arrowMesh);
    this.smoothNudgeDeg = 0;

    // Dynamic object pools / containers
    this.waypointGroup = new THREE.Group();
    this.chevronGroup = new THREE.Group();
    this.obstacleGroup = new THREE.Group();
    this.particleGroup = new THREE.Group();
    this.skyCreatureGroup = new THREE.Group();
    this.projectileGroup = new THREE.Group();
    this.worldGroup.add(
      this.waypointGroup,
      this.chevronGroup,
      this.obstacleGroup,
      this.particleGroup,
      this.skyCreatureGroup,
      this.projectileGroup
    );

    this.waypointMeshes = [];
    this.chevronMeshes = [];
    this.obstacleMeshes = [];
    this.particles = [];
    this.skyCreatureSpecs = null;
    this.skyCreatures = [];
    this.shotProjectiles = [];
    this._skySpawnCooldown = 2.4;
    this._skyNextId = 1;
    this._skySpawnCount = 0;
    this._skyKillCount = 0;
    this.buddyBonkTimer = 0;
    this.onBiboBonked = null;
    this.onBossSpawned = null;
    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();
    this.destinationBeacon = this._createDestinationBeacon();
    this.destinationBeacon.visible = false;
    this.worldGroup.add(this.destinationBeacon);

    // Animated 3D Trail Buddy character that walks ahead on the path & waits for you
    this.buddy = this._createTrailBuddy(0xff4d1a, 0xf4b400);
    this.buddy.visible = false;
    this.worldGroup.add(this.buddy);
    this.buddyState = {
      pos: null,
      wpIdx: 0,
      mode: 'walk', // 'walk' | 'wait' | 'celebrate'
      yaw: 0,
      walkCycle: 0,
      hopTimer: 0,
      trailSig: '',
    };

    // Duo Partner's 3D Chubby Buddy (vivid cobalt jacket so you can tell them apart!)
    this.partnerBuddy = this._createTrailBuddy(0x2155cd, 0x2155cd);
    this.partnerBuddy.visible = false;
    this.partnerBeam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.4, 34, 14, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0x2155cd,
        transparent: true,
        opacity: 0.2,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.partnerBeam.position.y = 17;
    this.partnerBeam.visible = false;
    this.partnerBuddy.add(this.partnerBeam);
    this.worldGroup.add(this.partnerBuddy);
    this.partnerState = {
      pos: null,
      yaw: 0,
      walkCycle: 0,
      lastSteps: 0,
      strideEnergy: 0,
      waveTimer: 0,
      revealed: false,
      revealAnim: 0,
    };
    this.onPartnerFound = null;

    // Choreographed Duo Meetup animation (run together -> squishy hug -> high-five -> confetti!)
    this.duoMeetup = {
      active: false,
      timer: 0,
      impactFired: false,
      burstCooldown: 0,
      spot: null,
    };

    // Equipped Following Pet that waddles & hops right behind Orange Bibo in AR!
    this._wardrobeTexCache = new Map();
    this.petBuddy = this._createPetBuddy();
    this.petBuddy.visible = false;
    this.worldGroup.add(this.petBuddy);
    this.petState = {
      pos: null,
      hopTimer: 0,
      walkCycle: 0,
      equippedPetId: 'pet-none',
    };

    // Growing Bibo Squad Followers (Bibo #2, #3, #4... who already met up and march WITH you!)
    this.squadGroup = new THREE.Group();
    this.worldGroup.add(this.squadGroup);
    this.squadFollowersPool = [];
    this.squadHopTimer = 0;

    // Subtle ground-lock scan reticle (shown briefly in WebXR when locking onto sidewalk)
    this.xrReticle = this._createXRReticle();
    this.xrReticle.visible = false;
    this.scene.add(this.xrReticle);

    this.clock = new THREE.Clock();
    this.showBackdrop = true;
    this.spriteSets = null;
    this._currentEquipped = loadProfile().equipped;
    this.easterState = {
      megaChonk: false,
      arBoopChonkTimer: 0,
      sunrisePace: false,
      partyMode: false,
    };

    window.addEventListener('resize', () => this.resize());
    this.applyWardrobe(this._currentEquipped);
    this._bootSprites();
    // Upgrade Marketplace skin, gear & following pet to Nano Banana artwork once loaded!
    loadMarketArtwork().then(() => {
      this._wardrobeTexCache.clear();
      this.applyWardrobe(this._currentEquipped);
    });
  }

  /**
   * Load Paper-Mario style 2D Nano Banana illustrated sprite sheets for Bibo & Partner Bibo.
   */
  async _bootSprites() {
    try {
      const sets = await loadBiboSpriteSets();
      this.spriteSets = sets;
      const attach = (buddyObj, set) => {
        const ud = buddyObj && buddyObj.userData;
        if (!ud || !ud.spriteMesh || !set) return;
        ud.spriteFrames = set;
        ud.spriteMesh.material.map = set.walkA;
        ud.spriteMesh.material.needsUpdate = true;
        ud.spritePivot.visible = true;
        ud.rig.visible = false;
      };
      attach(this.buddy, sets.bibo);
      attach(this.partnerBuddy, sets.partner);
      this.applyWardrobe(this._currentEquipped);
    } catch (err) {
      console.warn('[BiboSprites] Falling back to 3D buddy:', err);
    }

    // Load Nano Banana animated flying sky creatures in parallel
    loadSkyCreatureSprites()
      .then((specs) => {
        this.skyCreatureSpecs = specs;
      })
      .catch((err) => {
        console.warn('[SkyCreatures] Could not load sky pests sheet:', err);
      });
  }

  get isXRActive() {
    return Boolean(this.xrSession);
  }

  startLoop(onFrame) {
    this.renderer.setAnimationLoop((time, xrFrame) => {
      onFrame(time || performance.now(), xrFrame || null);
    });
  }

  async isWebXRSupported() {
    if (!navigator.xr || typeof navigator.xr.isSessionSupported !== 'function') {
      return false;
    }
    try {
      return await navigator.xr.isSessionSupported('immersive-ar');
    } catch {
      return false;
    }
  }

  async startWebXR(overlayRoot, onEnd) {
    if (this.xrSession) return true;
    if (!navigator.xr || typeof navigator.xr.requestSession !== 'function') {
      return false;
    }

    // Call requestSession synchronously inside user gesture (never await isSessionSupported first!)
    const sessionInit = {
      optionalFeatures: ['hit-test', 'anchors', 'local-floor', 'dom-overlay', 'camera-access'],
    };
    if (overlayRoot) {
      sessionInit.domOverlay = { root: overlayRoot };
    }

    try {
      const session = await navigator.xr.requestSession('immersive-ar', sessionInit);
      this.xrSession = session;
      this.xrGroundLocked = false;
      this.xrFloorAnchor = null;
      this._xrCreatingAnchor = false;
      this._xrAnchorOffsetX = 0;
      this._xrAnchorOffsetZ = 0;
      this._xrUsingLocalFloor = false;
      this.xrGroundY = -EYE_HEIGHT;
      this.xrNorthOffsetRad = null;
      this._xrNorthLockedWithCompass = false;
      this.xrAnchorPos = null;
      this.xrAnchorGps = null;
      this.xrLastEffectiveHeading = null;
      this.xrLastEffectivePos = null;
      this._xrGroundLockTimer = 0;

      session.addEventListener('end', () => {
        this._cleanupWebXRState();
        if (onEnd) onEnd();
      });

      // Prefer 'local-floor' (ARCore native floor y=0), gracefully fall back to 'local'
      try {
        this.renderer.xr.setReferenceSpaceType('local-floor');
        await this.renderer.xr.setSession(session);
        this._xrUsingLocalFloor = true;
        this.xrGroundY = 0;
      } catch {
        this.renderer.xr.setReferenceSpaceType('local');
        await this.renderer.xr.setSession(session);
        this._xrUsingLocalFloor = false;
        this.xrGroundY = -EYE_HEIGHT;
      }

      try {
        if (typeof XRWebGLBinding !== 'undefined') {
          this.xrGlBinding = new XRWebGLBinding(session, this.renderer.getContext());
        }
      } catch {
        this.xrGlBinding = null;
      }

      this.xrRefSpace = this.renderer.xr.getReferenceSpace();
      // Initialize hit-test asynchronously so startWebXR never blocks frame 0 rendering!
      session
        .requestReferenceSpace('viewer')
        .then((viewerSpace) => {
          if (this.xrSession !== session) return;
          this.xrViewerSpace = viewerSpace;
          if (typeof session.requestHitTestSource === 'function') {
            return session.requestHitTestSource({ space: viewerSpace });
          }
          return null;
        })
        .then((hitTestSource) => {
          if (this.xrSession !== session) {
            if (hitTestSource) {
              try {
                hitTestSource.cancel();
              } catch {
                // ignore
              }
            }
            return;
          }
          this.xrHitTestSource = hitTestSource || null;
        })
        .catch(() => {
          this.xrHitTestSource = null;
        });

      return true;
    } catch {
      this._cleanupWebXRState();
      return false;
    }
  }

  async stopWebXR() {
    if (!this.xrSession) return;
    try {
      await this.xrSession.end();
    } catch {
      this._cleanupWebXRState();
    }
  }

  _cleanupWebXRState() {
    if (this.xrHitTestSource) {
      try {
        this.xrHitTestSource.cancel();
      } catch {
        // ignore
      }
    }
    if (this.xrFloorAnchor) {
      try {
        this.xrFloorAnchor.delete();
      } catch {
        // ignore
      }
      this.xrFloorAnchor = null;
    }
    this._xrCreatingAnchor = false;
    this._xrAnchorOffsetX = 0;
    this._xrAnchorOffsetZ = 0;
    this._xrUsingLocalFloor = false;
    this.xrSession = null;
    this.xrRefSpace = null;
    this.xrViewerSpace = null;
    this.xrHitTestSource = null;
    this.xrGlBinding = null;
    if (this._pendingSnapRequest) {
      const req = this._pendingSnapRequest;
      this._pendingSnapRequest = null;
      req.resolve({ cameraCanvas: null, arCanvas: null });
    }
    this.xrGroundLocked = false;
    this.xrNorthOffsetRad = null;
    this._xrNorthLockedWithCompass = false;
    this.xrAnchorPos = null;
    this.xrAnchorGps = null;
    this.xrLastEffectiveHeading = null;
    this.xrLastEffectivePos = null;
    this.xrLastPitchDeg = null;
    this.camAnchorGps = null;
    this.camLastEffectivePos = null;
    this._lastAppliedGpsFixAt = 0;
    this.trackingMode = 'cam-3dof';
    this.xrReticle.visible = false;
    this.worldGroup.position.set(0, 0, 0);
    this.worldGroup.rotation.set(0, 0, 0);
    this.camera.position.set(0, EYE_HEIGHT, 0);
    this.resize();
  }

  _createXRReticle() {
    const geo = new THREE.RingGeometry(0.18, 0.26, 32);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xff4d1a,
      transparent: true,
      opacity: 0.8,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    return new THREE.Mesh(geo, mat);
  }

  resize() {
    if (this.xrSession) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  /**
   * Subtle ground grid visible only when camera feed is off (Simulator / fallback mode).
   */
  _createSimBackdrop() {
    const group = new THREE.Group();
    const grid = new THREE.GridHelper(160, 40, 0xff4d1a, 0x2e3b31);
    grid.position.y = 0.01;
    grid.material.opacity = 0.4;
    grid.material.transparent = true;
    group.add(grid);
    return group;
  }

  /**
   * Flat glowing chevron arrow pointing along -Z (forward).
   */
  _createChevronGeometry() {
    const shape = new THREE.Shape();
    shape.moveTo(0, 0.72);
    shape.lineTo(0.75, -0.35);
    shape.lineTo(0.36, -0.35);
    shape.lineTo(0, 0.18);
    shape.lineTo(-0.36, -0.35);
    shape.lineTo(-0.75, -0.35);
    shape.closePath();

    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    return geo;
  }

  /**
   * Floating hand-inked 2.5D comic pointer dart hovering below eye level ahead of the player,
   * rotating smoothly toward the next orb (or steering around YOLO obstacles).
   */
  _createGuideArrow() {
    const group = new THREE.Group();

    const mat = new THREE.MeshBasicMaterial({
      map: this.propTex.guideDartNormal,
      transparent: true,
      alphaTest: 0.08,
      side: THREE.DoubleSide,
    });
    const dartGeo = new THREE.PlaneGeometry(0.78, 0.92);
    dartGeo.rotateX(-Math.PI / 2); // Lies flat horizontally pointing along -Z
    const dart = new THREE.Mesh(dartGeo, mat);
    group.add(dart);

    group.userData.material = mat;
    group.visible = false;
    return group;
  }

  /**
   * Tall sunlit beacon beam + hand-inked golden summit trophy + inked ground ring.
   */
  _createDestinationBeacon() {
    const group = new THREE.Group();

    // Soft warm vertical sunlight pillar
    const beamGeo = new THREE.CylinderGeometry(0.45, 0.9, 55, 20, 1, true);
    const beamMat = new THREE.MeshBasicMaterial({
      color: 0xf4b400,
      transparent: true,
      opacity: 0.2,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.position.y = 27.5;
    group.add(beam);

    // Hand-inked golden ground ring
    const ringGeo = new THREE.PlaneGeometry(3.8, 3.8);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      map: this.propTex.groundRingGold,
      transparent: true,
      alphaTest: 0.06,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.y = 0.06;
    group.add(ring);
    group.userData.ring = ring;

    // Billboarded hand-inked crowned summit trophy
    const crownGeo = new THREE.PlaneGeometry(2.9, 2.9);
    const crownMat = new THREE.MeshBasicMaterial({
      map: this.propTex.summitTrophy,
      transparent: true,
      alphaTest: 0.08,
      side: THREE.DoubleSide,
    });
    const crown = new THREE.Mesh(crownGeo, crownMat);
    crown.position.y = 3.2;
    group.add(crown);
    group.userData.crown = crown;

    return group;
  }

  /**
   * Stylized low-poly 3D Trail Buddy (Scout Fox/Explorer) in sunlit outdoor colors.
   * Built facing +Z so Math.atan2(dx, dz) aims its face directly at any target.
   */
  _createTrailBuddy(accentHex = 0xff4d1a, ringHex = 0xf4b400) {
    const root = new THREE.Group();

    const matBlaze = new THREE.MeshStandardMaterial({
      color: accentHex,
      emissive: accentHex,
      emissiveIntensity: 0.22,
      roughness: 0.45,
      metalness: 0.08,
    });
    const matPaper = new THREE.MeshStandardMaterial({
      color: 0xf4eee2,
      emissive: 0x3b352a,
      emissiveIntensity: 0.18,
      roughness: 0.5,
    });
    const matInk = new THREE.MeshStandardMaterial({
      color: 0x141914,
      roughness: 0.6,
    });
    const matGold = new THREE.MeshStandardMaterial({
      color: 0xf4b400,
      emissive: 0x996d00,
      emissiveIntensity: 0.35,
      roughness: 0.3,
      metalness: 0.25,
    });

    // Hand-inked ground contact ring so Paper-Bibo feels firmly planted on pavement
    const groundRingGeo = new THREE.PlaneGeometry(1.5, 1.5);
    groundRingGeo.rotateX(-Math.PI / 2);
    const groundRing = new THREE.Mesh(
      groundRingGeo,
      new THREE.MeshBasicMaterial({
        map: ringHex === 0x2155cd ? this.propTex.groundRingCobalt : this.propTex.groundRingGold,
        transparent: true,
        alphaTest: 0.06,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    groundRing.position.y = 0.04;
    root.add(groundRing);

    // Articulated rig (waddles, squishes & hops cleanly above groundRing)
    const rig = new THREE.Group();
    root.add(rig);

    const matBlush = new THREE.MeshStandardMaterial({
      color: 0xff857a,
      emissive: 0xe6534b,
      emissiveIntensity: 0.3,
      roughness: 0.55,
    });

    // Stubby chubby legs (wider stance, pivoted at y = 0.32)
    const makeLeg = (x) => {
      const pivot = new THREE.Group();
      pivot.position.set(x, 0.32, 0);
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.1, 0.22, 12), matInk);
      leg.position.y = -0.11;
      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.14, 0.28), matBlaze);
      boot.position.set(0, -0.25, 0.05);
      pivot.add(leg, boot);
      return pivot;
    };
    const leftLeg = makeLeg(-0.2);
    const rightLeg = makeLeg(0.2);
    rig.add(leftLeg, rightLeg);

    // Plump round chubby belly + cream tummy patch + gold scarf + chunky pack
    const torso = new THREE.Group();
    torso.position.y = 0.68;
    const belly = new THREE.Mesh(new THREE.SphereGeometry(0.42, 18, 14), matBlaze);
    torso.add(belly);

    const tummy = new THREE.Mesh(new THREE.SphereGeometry(0.31, 16, 12), matPaper);
    tummy.position.set(0, -0.05, 0.19);
    torso.add(tummy);

    const scarf = new THREE.Mesh(new THREE.TorusGeometry(0.28, 0.075, 8, 18), matGold);
    scarf.rotation.x = Math.PI / 2;
    scarf.position.y = 0.34;
    torso.add(scarf);

    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.36, 0.24), matGold);
    pack.position.set(0, 0.04, -0.36);
    torso.add(pack);
    rig.add(torso);

    // Stubby cute arms sticking out from the round belly (pivoted at x = ±0.43, y = 0.8)
    const makeArm = (x) => {
      const pivot = new THREE.Group();
      pivot.position.set(x, 0.8, 0);
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.088, 0.26, 10), matPaper);
      arm.position.y = -0.12;
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.1, 10, 10), matInk);
      hand.position.y = -0.26;
      pivot.add(arm, hand);
      return pivot;
    };
    const leftArm = makeArm(-0.43);
    const rightArm = makeArm(0.43);
    rig.add(leftArm, rightArm);

    // Big cute plush head + rosy cheeks + sparkle eyes + round ears
    const head = new THREE.Group();
    head.position.y = 1.24;

    const skull = new THREE.Mesh(new THREE.SphereGeometry(0.32, 18, 14), matPaper);
    head.add(skull);

    const eyeGeo = new THREE.SphereGeometry(0.056, 10, 10);
    const leftEye = new THREE.Mesh(eyeGeo, matInk);
    leftEye.position.set(-0.125, 0.02, 0.275);
    const rightEye = new THREE.Mesh(eyeGeo, matInk);
    rightEye.position.set(0.125, 0.02, 0.275);
    head.add(leftEye, rightEye);

    const cheekGeo = new THREE.SphereGeometry(0.058, 10, 8);
    const leftCheek = new THREE.Mesh(cheekGeo, matBlush);
    leftCheek.position.set(-0.21, -0.055, 0.23);
    const rightCheek = new THREE.Mesh(cheekGeo, matBlush);
    rightCheek.position.set(0.21, -0.055, 0.23);
    head.add(leftCheek, rightCheek);

    const earGeo = new THREE.SphereGeometry(0.11, 12, 10);
    const leftEar = new THREE.Mesh(earGeo, matBlaze);
    leftEar.position.set(-0.24, 0.24, -0.02);
    const rightEar = new THREE.Mesh(earGeo, matBlaze);
    rightEar.position.set(0.24, 0.24, -0.02);
    head.add(leftEar, rightEar);

    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.23, 0.13, 16), matBlaze);
    cap.position.set(0, 0.28, -0.02);
    head.add(cap);

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.042, 0.16), matInk);
    visor.position.set(0, 0.23, 0.19);
    head.add(visor);

    rig.add(head);

    // Paper-Mario style 2D illustrated sprite billboard (shown once Nano Banana sheets load!)
    const spritePivot = new THREE.Group();
    spritePivot.visible = false;
    const spriteMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      alphaTest: 0.08,
      side: THREE.DoubleSide,
    });
    const spriteMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.75, 1.75), spriteMat);
    spriteMesh.position.y = 0.875; // Bottom of boots cleanly rests at y = 0
    spritePivot.add(spriteMesh);

    // Optional animated Hat overlay cleanly perched on top of Bibo's head!
    const hatOverlay = new THREE.Mesh(
      new THREE.PlaneGeometry(0.92, 0.92),
      new THREE.MeshBasicMaterial({
        transparent: true,
        alphaTest: 0.08,
        side: THREE.DoubleSide,
      })
    );
    hatOverlay.position.set(0, 1.62, 0.05);
    hatOverlay.visible = false;
    spritePivot.add(hatOverlay);

    root.add(spritePivot);

    // Hand-inked floating star diamond above Bibo's head
    const marker = new THREE.Mesh(
      new THREE.PlaneGeometry(0.42, 0.42),
      new THREE.MeshBasicMaterial({
        map: this.propTex.burstStarGold,
        transparent: true,
        alphaTest: 0.08,
        side: THREE.DoubleSide,
      })
    );
    marker.position.y = 1.98;
    root.add(marker);

    root.userData = {
      rig,
      spritePivot,
      spriteMesh,
      spriteFrames: null,
      hatOverlay,
      matBlaze,
      leftLeg,
      rightLeg,
      leftArm,
      rightArm,
      head,
      torso,
      marker,
      groundRing,
    };
    return root;
  }

  _createPetBuddy() {
    const root = new THREE.Group();
    const ringGeo = new THREE.PlaneGeometry(0.92, 0.92);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        map: this.propTex.groundRingGold,
        transparent: true,
        alphaTest: 0.06,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    ring.position.y = 0.04;
    root.add(ring);

    const pivot = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      alphaTest: 0.08,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.95), mat);
    mesh.position.y = 0.48;
    pivot.add(mesh);
    root.add(pivot);

    root.userData = { pivot, mesh, ring };
    return root;
  }

  _getWardrobeTexture(itemId) {
    if (this._wardrobeTexCache.has(itemId)) {
      return this._wardrobeTexCache.get(itemId);
    }
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    drawAccessoryArtwork(canvas.getContext('2d'), itemId, 256);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this._wardrobeTexCache.set(itemId, tex);
    return tex;
  }

  /**
   * Apply equipped Marketplace skin, headgear, clothes, shoes, and following pet live to Bibo!
   */
  applyWardrobe(equipped = {}) {
    this._currentEquipped = { ...equipped };
    const ud = this.buddy && this.buddy.userData;
    if (!ud) return;

    // 1. Whole Bibo Skin: supports BOTH 4-frame (2x2) AND 8-frame (4x2) animated sprite sheets!
    const skinId = equipped.skin || 'skin-blaze';
    const skin = getItemById(skinId);
    const animCanvases = getAnimatedSpriteSet(skinId);
    const convertAnimSet = (prefix, set) => {
      const toTex = (k, canvas) => {
        const key = `${prefix}:${k}`;
        if (this._wardrobeTexCache.has(key)) return this._wardrobeTexCache.get(key);
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.needsUpdate = true;
        this._wardrobeTexCache.set(key, tex);
        return tex;
      };
      const walk = (set.walk || [set.walkA, set.walkB]).map((c, i) => toTex(`w${i}`, c));
      const idle = (set.idle || [set.wait]).map((c, i) => toTex(`i${i}`, c));
      const cheer = (set.cheer || [set.cheer]).map((c, i) => toTex(`c${i}`, c));
      return {
        walk,
        idle,
        cheer,
        walkA: walk[0],
        walkB: walk[walk.length > 1 ? 1 : 0],
        wait: idle[0],
      };
    };

    if (animCanvases) {
      ud.spriteFrames = convertAnimSet(skinId, animCanvases);
      ud.spriteMesh.material.color.set('#ffffff');
      ud.spriteMesh.material.map = ud.spriteFrames.walk[0];
      ud.spriteMesh.material.needsUpdate = true;
      ud.spritePivot.visible = true;
      ud.rig.visible = false;
    } else if (this.spriteSets && this.spriteSets.bibo) {
      const b = this.spriteSets.bibo;
      ud.spriteFrames = {
        walk: [b.walkA, b.walkB],
        idle: [b.wait],
        cheer: [b.cheer],
        hit: b.hit || null,
        ...b,
      };
      ud.spriteMesh.material.color.set('#ffffff');
      ud.spriteMesh.material.map = b.walkA;
      ud.spriteMesh.material.needsUpdate = true;
      ud.spritePivot.visible = true;
      ud.rig.visible = false;
    }
    if (skin && ud.matBlaze && skin.bodyHex) {
      ud.matBlaze.color.set(skin.bodyHex);
      ud.matBlaze.emissive.set(skin.bodyHex);
    }

    // 2. Animated Hat overlay perched cleanly on top of Bibo's head!
    const hatId = equipped.headgear || 'hat-none';
    this._equippedHatId = hatId;
    if (ud.hatOverlay) {
      if (!hatId || hatId === 'hat-none') {
        ud.hatOverlay.visible = false;
      } else {
        ud.hatOverlay.material.map = this._getWardrobeTexture(hatId);
        ud.hatOverlay.material.needsUpdate = true;
        ud.hatOverlay.position.y = hatId === 'hat-kitsune' ? 1.54 : 1.64;
        ud.hatOverlay.visible = true;
      }
    }

    // 3. Following Pet (supports BOTH 4-frame AND 8-frame animated sprite sheets!)
    const petId = equipped.pet || 'pet-none';
    this.petState.equippedPetId = petId;
    this.petState.frames = null;
    if (petId === 'pet-none') {
      this.petBuddy.visible = false;
      this.petState.pos = null;
    } else {
      const petAnim = getAnimatedSpriteSet(petId);
      if (petAnim) {
        this.petState.frames = convertAnimSet(petId, petAnim);
        this.petBuddy.userData.mesh.material.map = this.petState.frames.walk[0];
      } else {
        this.petBuddy.userData.mesh.material.map = this._getWardrobeTexture(petId);
      }
      this.petBuddy.userData.mesh.material.needsUpdate = true;
    }
  }

  _updatePetBuddy(playerPos, renderOriginPos, dt, elapsed) {
    const ps = this.petState;
    if (
      !ps.equippedPetId ||
      ps.equippedPetId === 'pet-none' ||
      !this.buddy.visible ||
      !playerPos ||
      !renderOriginPos
    ) {
      this.petBuddy.visible = false;
      return;
    }

    // Target spot: follow right behind Orange Bibo (~1.3m trailing along Bibo's trail)
    const buddyX = this.buddy.position.x;
    const buddyZ = this.buddy.position.z;
    const trailAngle = this.buddyState.yaw || 0;
    // Place pet ~1.25m behind & slightly to the left of Orange Bibo
    const desiredX = buddyX - Math.sin(trailAngle) * 1.15 - Math.cos(trailAngle) * 0.55;
    const desiredZ = buddyZ - Math.cos(trailAngle) * 1.15 + Math.sin(trailAngle) * 0.55;

    if (!ps.pos) {
      ps.pos = { x: desiredX, z: desiredZ };
    } else {
      const dx = desiredX - ps.pos.x;
      const dz = desiredZ - ps.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 25) {
        ps.pos.x = desiredX;
        ps.pos.z = desiredZ;
      } else if (dist > 0.15) {
        const followRate = Math.min(1, dt * 3.4);
        ps.pos.x += dx * followRate;
        ps.pos.z += dz * followRate;
        ps.walkCycle += dt * 12;
      }
    }

    if (ps.hopTimer > 0) ps.hopTimer = Math.max(0, ps.hopTimer - dt);

    const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);
    const facePlayerYaw = Math.atan2(playerLocal.east - ps.pos.x, -playerLocal.north - ps.pos.z);

    this.petBuddy.visible = true;
    this.petBuddy.position.set(ps.pos.x, 0, ps.pos.z);
    this.petBuddy.rotation.y = facePlayerYaw;

    const distFromPlayer = Math.hypot(playerLocal.east - ps.pos.x, -playerLocal.north - ps.pos.z);
    const petScale = Math.min(1.5, Math.max(0.88, 0.88 + distFromPlayer / 40));
    this.petBuddy.scale.setScalar(petScale);

    const { pivot, mesh } = this.petBuddy.userData;
    const isOrbPet = ps.equippedPetId === 'pet-wisp';
    const hopLift = ps.hopTimer > 0 ? Math.sin((ps.hopTimer / 0.65) * Math.PI) * 0.36 : 0;
    const bob = isOrbPet
      ? 0.22 + Math.sin(elapsed * 4.5) * 0.12
      : Math.abs(Math.sin(elapsed * 5.2 + ps.walkCycle * 0.35)) * 0.14;
    const squish = Math.sin(elapsed * 5.2) * 0.05;
    if (ps.frames) {
      const pick = (arr, rate) => arr[Math.floor(elapsed * rate) % arr.length];
      const petTex =
        ps.hopTimer > 0.12 || this.duoMeetup.active
          ? pick(ps.frames.cheer, 4.5)
          : this.buddyState.mode === 'walk'
            ? pick(ps.frames.walk, ps.frames.walk.length > 2 ? 6.5 : 2.6)
            : pick(ps.frames.idle, 2.2);
      if (mesh.material.map !== petTex) {
        mesh.material.map = petTex;
        mesh.material.needsUpdate = true;
      }
    }
    pivot.position.y = bob + hopLift;
    pivot.rotation.z = Math.sin(elapsed * 4.8) * 0.09;
    pivot.scale.set(1 + squish, 1 - squish, 1);
  }

  /**
   * Reset Trail Buddy position (called when a new trail starts or is cleared).
   */
  resetTrailBuddy() {
    this.buddyState.pos = null;
    this.buddyState.wpIdx = 0;
    this.buddyState.mode = 'walk';
    this.buddyState.hopTimer = 0;
    this.buddyState.trailSig = '';
    this.buddy.visible = false;
  }

  /**
   * Relocate Bibo and the current anchor from a provisional origin to the first real GPS fix
   * WITHOUT rotating the trail or resetting Bibo's position relative to the player!
   */
  relocateOriginForFirstGpsFix(oldOrigin, newOrigin, waypoints) {
    if (!oldOrigin || !newOrigin) return;
    if (this.buddyState.pos) {
      const enu = latLngToLocalENU(oldOrigin, this.buddyState.pos);
      this.buddyState.pos = offsetLatLng(newOrigin, enu.east, enu.north);
      if (waypoints && waypoints.length > 0) {
        const last = waypoints[waypoints.length - 1];
        this.buddyState.trailSig = `${waypoints.length}:${last.lat.toFixed(5)},${last.lng.toFixed(5)}`;
      }
    }
    if (this.xrAnchorGps) {
      const enu = latLngToLocalENU(oldOrigin, this.xrAnchorGps);
      this.xrAnchorGps = offsetLatLng(newOrigin, enu.east, enu.north);
    }
    if (this.camAnchorGps) {
      const enu = latLngToLocalENU(oldOrigin, this.camAnchorGps);
      this.camAnchorGps = offsetLatLng(newOrigin, enu.east, enu.north);
    }
  }

  /**
   * Rotate Bibo around the starter origin by ONLY the compass North-calibration delta
   * (preserving Bibo's physical position relative to the player even if the user already turned!).
   */
  rotateTrailBuddyAroundOrigin(origin, deltaHeadingDeg, waypoints) {
    if (!origin || !Number.isFinite(deltaHeadingDeg)) return;
    const rad = deltaHeadingDeg * DEG2RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    if (this.buddyState.pos) {
      const enu = latLngToLocalENU(origin, this.buddyState.pos);
      const rotE = enu.east * cos + enu.north * sin;
      const rotN = enu.north * cos - enu.east * sin;
      this.buddyState.pos = offsetLatLng(origin, rotE, rotN);
      this.buddyState.yaw -= rad;
      if (waypoints && waypoints.length > 0) {
        const last = waypoints[waypoints.length - 1];
        this.buddyState.trailSig = `${waypoints.length}:${last.lat.toFixed(5)},${last.lng.toFixed(5)}`;
      }
    }
    if (this.camAnchorGps) {
      const enu = latLngToLocalENU(origin, this.camAnchorGps);
      const rotE = enu.east * cos + enu.north * sin;
      const rotN = enu.north * cos - enu.east * sin;
      this.camAnchorGps = offsetLatLng(origin, rotE, rotN);
    }
  }

  /**
   * Trigger a celebratory jump/spin when the player collects an orb!
   */
  triggerBuddyCelebrate() {
    this.buddyState.hopTimer = 0.65;
    this.petState.hopTimer = 0.65;
    this.squadHopTimer = 0.75;
  }

  /**
   * Easter Egg Controls: Mega Chonk AR Mode, Cozy Sunrise Pace, Party Mode & AR Tap Boops!
   */
  setMegaChonkMode(enabled) {
    this.easterState.megaChonk = Boolean(enabled);
    if (this.easterState.megaChonk && this.buddy.visible) {
      this.buddyState.hopTimer = 0.85;
      this.spawnMeetupConfettiBurst(this.buddy.position.x, -this.buddy.position.z, false);
    }
    return this.easterState.megaChonk;
  }

  setSunrisePace(enabled) {
    this.easterState.sunrisePace = Boolean(enabled);
    if (enabled && this.buddy.visible) {
      this.buddyState.hopTimer = 0.7;
      this.spawnCollectionBurst(this.buddy.position.x, -this.buddy.position.z);
    }
  }

  triggerPartyBurst() {
    this.easterState.partyMode = true;
    if (this.buddy.visible) {
      this.buddyState.hopTimer = 0.9;
      this.petState.hopTimer = 0.9;
      this.spawnMeetupConfettiBurst(this.buddy.position.x, -this.buddy.position.z, true);
    }
  }

  triggerBuddyArBoop(isMega = false) {
    this.buddyState.hopTimer = isMega ? 0.95 : 0.65;
    if (isMega) {
      this.easterState.arBoopChonkTimer = 2.4;
    }
    if (this.buddy.visible) {
      if (isMega) {
        this.spawnMeetupConfettiBurst(this.buddy.position.x, -this.buddy.position.z, false);
      } else {
        this.spawnCollectionBurst(this.buddy.position.x, -this.buddy.position.z);
      }
    }
  }

  triggerPetArBoop() {
    this.petState.hopTimer = 0.85;
    if (this.petBuddy.visible) {
      this.spawnCollectionBurst(this.petBuddy.position.x, -this.petBuddy.position.z);
    }
  }

  /**
   * Return the active perspective camera (first sub-camera of Three's ArrayCamera in WebXR!).
   */
  _getActiveCamera() {
    if (this.isXRActive) {
      const xrCam = this.renderer.xr.getCamera(this.camera);
      if (xrCam && xrCam.cameras && xrCam.cameras.length > 0) {
        return xrCam.cameras[0];
      }
      return xrCam || this.camera;
    }
    return this.camera;
  }

  /**
   * Screen-space hit test so tapping directly on Orange Bibo, your Pet, or Blue Bibo in AR
   * triggers playful field boops & reactions!
   */
  hitTestBuddyTap(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const h = rect.height || window.innerHeight;
    if (!w || !h) return null;
    const cam = this._getActiveCamera();
    cam.updateMatrixWorld();

    const testObj = (obj, yOffset, hitRadiusPx) => {
      if (!obj || !obj.visible) return null;
      const worldPos = new THREE.Vector3();
      obj.getWorldPosition(worldPos);
      worldPos.y += yOffset * (obj.scale ? obj.scale.y : 1);
      worldPos.project(cam);
      if (worldPos.z < -1 || worldPos.z > 1) return null;
      const sx = rect.left + (worldPos.x * 0.5 + 0.5) * w;
      const sy = rect.top + (-worldPos.y * 0.5 + 0.5) * h;
      const d = Math.hypot(clientX - sx, clientY - sy);
      return d <= hitRadiusPx ? { dist: d, sx, sy } : null;
    };

    const hits = [];
    const petHit = testObj(this.petBuddy, 0.45, 76);
    if (petHit) hits.push({ target: 'pet', petId: this.petState.equippedPetId, ...petHit });
    const buddyHit = testObj(this.buddy, 0.95, 100);
    if (buddyHit) hits.push({ target: 'buddy', ...buddyHit });
    const partnerHit = testObj(this.partnerBuddy, 0.95, 100);
    if (partnerHit) hits.push({ target: 'partner', ...partnerHit });

    if (!hits.length) return null;
    hits.sort((a, b) => a.dist - b.dist);
    return hits[0];
  }

  /**
   * Project any world-space THREE.Vector3 to client viewport coordinates.
   */
  _projectToScreen(worldPos) {
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const h = rect.height || window.innerHeight;
    if (!w || !h) return null;
    const cam = this._getActiveCamera();
    cam.updateMatrixWorld();
    const p = worldPos.clone().project(cam);
    if (p.z < -1 || p.z > 1) return null;
    return {
      sx: rect.left + (p.x * 0.5 + 0.5) * w,
      sy: rect.top + (-p.y * 0.5 + 0.5) * h,
    };
  }

  /**
   * Check whether any flying sky creature is currently active around Bibo.
   */
  hasActiveSkyCreatures() {
    return this.skyCreatures.length > 0;
  }

  /**
   * Draw/update a crisp comic segmented HP bar texture floating above multi-hit monsters & bosses.
   */
  _redrawMonsterHpBar(c) {
    if (!c.hpCanvas || !c.hpTex) return;
    const ctx = c.hpCanvas.getContext('2d');
    const w = c.hpCanvas.width;
    const h = c.hpCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Outer thick #141914 pill border
    ctx.fillStyle = '#141914';
    ctx.beginPath();
    ctx.roundRect(4, 4, w - 8, h - 8, 12);
    ctx.fill();

    if (c.shieldActive) {
      // Electric cobalt-gold SHIELD active banner!
      ctx.fillStyle = '#2155cd';
      ctx.beginPath();
      ctx.roundRect(10, 10, w - 20, h - 20, 8);
      ctx.fill();
      ctx.fillStyle = '#fef08a';
      ctx.font = '800 18px "Space Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('SHIELD!', w * 0.5, h * 0.52);
    } else {
      const maxHp = Math.max(1, c.maxHp);
      const padX = 11;
      const gap = 5;
      const innerW = w - padX * 2;
      const segW = (innerW - gap * (maxHp - 1)) / maxHp;
      for (let i = 0; i < maxHp; i++) {
        const sx = padX + i * (segW + gap);
        const filled = i < c.hp;
        ctx.fillStyle = filled
          ? c.spec.tier === 'boss'
            ? '#e52521'
            : c.spec.mechanic === 'armor' && c.hp === maxHp
              ? '#f4b400'
              : '#ff4d1a'
          : '#333b33';
        ctx.beginPath();
        ctx.roundRect(sx, 11, segW, h - 22, 6);
        ctx.fill();
      }
    }
    c.hpTex.needsUpdate = true;
  }

  /**
   * Lock onto the closest flying sky creature under a screen tap so a thrown Ninja Star / Kunai
   * can fly from the bottom edge of the screen straight into it before impacting!
   * Multi-HP monsters allow rapid consecutive throws until enough hits are in flight.
   */
  lockSkyCreatureTarget(clientX, clientY) {
    if (!this.skyCreatures.length) return null;
    this.worldGroup.updateMatrixWorld(true);
    const worldPos = new THREE.Vector3();
    let best = null;

    for (let i = 0; i < this.skyCreatures.length; i++) {
      const c = this.skyCreatures[i];
      if (!c.group.visible) continue;
      // Allow tapping shielded boss (so you see/hear the shield clang!), or any creature with remaining HP
      if (!c.shieldActive && c.hp - (c.pendingHits || 0) <= 0) continue;
      c.group.getWorldPosition(worldPos);
      const scr = this._projectToScreen(worldPos);
      if (!scr) continue;
      const dist = Math.hypot(clientX - scr.sx, clientY - scr.sy);
      const hitRadius = c.spec.tier === 'boss' ? 132 : 115;
      if (dist <= hitRadius && (!best || dist < best.dist)) {
        best = { creature: c, dist, sx: scr.sx, sy: scr.sy };
      }
    }

    if (!best) return null;
    if (!best.creature.shieldActive) {
      best.creature.pendingHits = (best.creature.pendingHits || 0) + 1;
    }
    // Flash target reticle bright white/gold while weapon is flying toward it!
    if (best.creature.ringMesh && !best.creature.shieldActive) {
      best.creature.ringMesh.material.color.setHex(0xfffdf8);
      best.creature.ringMesh.material.opacity = 1;
      best.creature.ringMesh.scale.setScalar(1.28);
    }
    return {
      id: best.creature.id,
      creatureId: best.creature.spec.id,
      creatureName: best.creature.spec.name,
      tier: best.creature.spec.tier,
      mechanic: best.creature.spec.mechanic,
      wasDiving: best.creature.phase === 'dive',
      accent: best.creature.spec.accent,
      sx: best.sx,
      sy: best.sy,
    };
  }

  /**
   * Query a locked creature's live viewport coordinates so thrown weapons smoothly home in!
   */
  getSkyCreatureScreenPos(id) {
    const c = this.skyCreatures.find((item) => item.id === id);
    if (!c || !c.group.visible) return null;
    this.worldGroup.updateMatrixWorld(true);
    const worldPos = new THREE.Vector3();
    c.group.getWorldPosition(worldPos);
    return this._projectToScreen(worldPos);
  }

  /**
   * Apply impact damage (or shield bounce / armor crack / dodge / blink / KO!) when a thrown
   * Ninja Star or Kunai reaches the target creature!
   */
  hitSkyCreatureById(id) {
    const idx = this.skyCreatures.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const c = this.skyCreatures[idx];
    c.pendingHits = Math.max(0, (c.pendingHits || 0) - 1);

    this.worldGroup.updateMatrixWorld(true);
    const worldPos = new THREE.Vector3();
    c.group.getWorldPosition(worldPos);
    const scr = this._projectToScreen(worldPos);
    const sx = scr ? scr.sx : window.innerWidth * 0.5;
    const sy = scr ? scr.sy : window.innerHeight * 0.45;

    // 1) Sky Wyvern Boss Shield deflects hits!
    if (c.shieldActive) {
      c.hitFlashTimer = 0.16;
      this.spawnCreaturePopBurst(c.group.position.x, c.group.position.y, c.group.position.z, 6);
      return {
        outcome: 'blocked',
        hit: false,
        creatureId: c.spec.id,
        creatureName: c.spec.name,
        hp: c.hp,
        maxHp: c.maxHp,
        sx,
        sy,
      };
    }

    // 2) Apply 1 damage
    c.hp = Math.max(0, c.hp - 1);
    c.hitFlashTimer = 0.24;

    if (c.hp > 0) {
      // Survived hit! Execute signature complex monster counter-mechanic!
      this._redrawMonsterHpBar(c);
      this.spawnCreaturePopBurst(c.group.position.x, c.group.position.y, c.group.position.z, 8);

      const bx = this.buddy.position.x;
      const bz = this.buddy.position.z;
      let reaction = 'hit';

      if (c.spec.mechanic === 'armor') {
        // Beetle Knight: armor cracks, knocks back away from Bibo & brief stun!
        c.armorBroken = true;
        c.stunTimer = 0.55;
        c.phase = 'swoop';
        c.phaseTimer = 0;
        c.group.position.y += 0.38;
        c.orbitRadius = Math.min(4.2, c.orbitRadius + 0.7);
        reaction = 'armor-crack';
      } else if (c.spec.mechanic === 'dodge') {
        // Cyclops Gargoyle: snaps sideways in a fast lateral juke!
        c.orbitDir *= -1;
        c.orbitAngle += c.orbitDir * 1.05;
        c.baseY = 2.0 + Math.random() * 1.15;
        c.phase = 'swoop';
        c.phaseTimer = 0;
        c.swoopDuration = 2.2 + Math.random() * 1.2;
        reaction = 'dodge';
      } else if (c.spec.mechanic === 'blink') {
        // Lantern Yokai: POOF! Teleports to the opposite side of Bibo!
        c.orbitAngle += Math.PI * (0.78 + Math.random() * 0.35);
        c.group.position.x = bx + Math.cos(c.orbitAngle) * c.orbitRadius;
        c.group.position.z = bz + Math.sin(c.orbitAngle) * c.orbitRadius;
        c.group.position.y = 2.3 + Math.random() * 0.8;
        c.blinkFadeTimer = 0.42;
        c.phase = 'swoop';
        c.phaseTimer = 0;
        this.spawnCreaturePopBurst(c.group.position.x, c.group.position.y, c.group.position.z, 6);
        reaction = 'blink';
      } else if (c.spec.mechanic === 'shield-boss') {
        // Sky Wyvern Boss: recoils & interrupts dive!
        c.stunTimer = 0.3;
        c.group.position.y += 0.3;
        if (c.phase === 'dive') {
          c.phase = 'swoop';
          c.phaseTimer = 0;
        }
        reaction = 'boss-hit';
      }

      return {
        outcome: 'damaged',
        hit: true,
        reaction,
        creatureId: c.spec.id,
        creatureName: c.spec.name,
        tier: c.spec.tier,
        hp: c.hp,
        maxHp: c.maxHp,
        sx,
        sy,
      };
    }

    // 3) DEFEATED! Big explosion & happy Bibo celebration!
    const isBoss = c.spec.tier === 'boss';
    this.spawnCreaturePopBurst(
      c.group.position.x,
      c.group.position.y,
      c.group.position.z,
      isBoss ? 28 : 16
    );
    if (isBoss) {
      this.spawnMeetupConfettiBurst(c.group.position.x, -c.group.position.z, false);
    }

    this._disposeSkyCreature(c);
    this.skyCreatures.splice(idx, 1);

    this._skyKillCount += 1;
    this.buddyState.hopTimer = isBoss ? 1.15 : 0.72;
    this._skySpawnCooldown = Math.max(this._skySpawnCooldown, isBoss ? 3.2 : 1.8);

    return {
      outcome: 'killed',
      hit: true,
      isBoss,
      points: c.spec.points || 1,
      creatureId: c.spec.id,
      creatureName: c.spec.name,
      tier: c.spec.tier,
      wasDiving: c.phase === 'dive',
      accent: c.spec.accent,
      sx,
      sy,
    };
  }

  defeatSkyCreatureById(id) {
    return this.hitSkyCreatureById(id);
  }

  shootSkyCreature(clientX, clientY) {
    const locked = this.lockSkyCreatureTarget(clientX, clientY);
    if (!locked) return null;
    return this.hitSkyCreatureById(locked.id);
  }

  /**
   * Fire a visible star-bolt into the sky toward a tapped screen point (when missing a pest).
   */
  fireSkyBoltAtScreen(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const h = rect.height || window.innerHeight;
    if (!w || !h) return;
    const cam = this._getActiveCamera();
    cam.updateMatrixWorld();
    this._ndc.set(
      ((clientX - rect.left) / w) * 2 - 1,
      -((clientY - rect.top) / h) * 2 + 1
    );
    this._raycaster.setFromCamera(this._ndc, cam);
    const targetWorld = new THREE.Vector3();
    this._raycaster.ray.at(11, targetWorld);
    this._spawnShotBolt(targetWorld);
  }

  _spawnShotBolt(targetWorldPos) {
    const cam = this._getActiveCamera();
    cam.updateMatrixWorld();
    const startWorld = new THREE.Vector3(0, -0.32, -0.65).applyMatrix4(cam.matrixWorld);
    const startLocal = this.worldGroup.worldToLocal(startWorld.clone());
    const endLocal = this.worldGroup.worldToLocal(targetWorldPos.clone());

    const boltGroup = new THREE.Group();
    const starMat = new THREE.MeshBasicMaterial({
      map: this.propTex.burstStarGold,
      transparent: true,
      opacity: 1,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const starMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.46), starMat);
    boltGroup.add(starMesh);

    const coreMat = new THREE.MeshBasicMaterial({
      color: 0xff4d1a,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const coreMesh = new THREE.Mesh(new THREE.RingGeometry(0.16, 0.24, 16), coreMat);
    boltGroup.add(coreMesh);

    boltGroup.position.copy(startLocal);
    this.projectileGroup.add(boltGroup);
    this.shotProjectiles.push({
      group: boltGroup,
      starMesh,
      coreMesh,
      start: startLocal,
      end: endLocal,
      life: 0,
      maxLife: 0.14,
    });
  }

  spawnCreaturePopBurst(x, y, z, count = 16) {
    const textures = [
      this.propTex.burstStarGold,
      this.propTex.burstStarBlaze,
      this.propTex.burstConfettiGold,
      this.propTex.burstConfettiBlaze,
      this.propTex.burstConfettiPaper,
    ];
    for (let i = 0; i < count; i++) {
      const tex = textures[i % textures.length];
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const size = 0.24 + Math.random() * 0.22;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
      mesh.position.set(x, y, z);
      const a1 = Math.random() * Math.PI * 2;
      const a2 = (Math.random() - 0.35) * Math.PI * 0.7;
      const speed = 2.0 + Math.random() * 3.8;
      this.particleGroup.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(a1) * Math.cos(a2) * speed,
        vy: Math.sin(a2) * speed + 1.4,
        vz: Math.sin(a1) * Math.cos(a2) * speed,
        gravity: 4.5,
        spin: (Math.random() - 0.5) * 14,
        isBillboard: true,
        life: 0,
        maxLife: 0.65 + Math.random() * 0.35,
      });
    }
  }

  _disposeSkyCreature(c) {
    this.skyCreatureGroup.remove(c.group);
    if (c.spriteMesh) {
      c.spriteMesh.geometry.dispose();
      c.spriteMesh.material.dispose();
    }
    if (c.ringMesh) {
      c.ringMesh.geometry.dispose();
      c.ringMesh.material.dispose();
    }
    if (c.shieldMesh) {
      c.shieldMesh.geometry.dispose();
      c.shieldMesh.material.dispose();
    }
    if (c.hpMesh) {
      c.hpMesh.geometry.dispose();
      c.hpMesh.material.dispose();
    }
    if (c.hpTex) {
      c.hpTex.dispose();
    }
  }

  _clearSkyCreatures() {
    for (let i = 0; i < this.skyCreatures.length; i++) {
      this._disposeSkyCreature(this.skyCreatures[i]);
    }
    this.skyCreatures = [];
  }

  _pickNextSkyCreatureSpec() {
    const pests = this.skyCreatureSpecs.filter((s) => s.tier === 'pest');
    const monsters = this.skyCreatureSpecs.filter((s) => s.tier === 'monster');
    const bosses = this.skyCreatureSpecs.filter((s) => s.tier === 'boss');
    const hasBossActive = this.skyCreatures.some((c) => c.spec.tier === 'boss');

    // Spawn the Crowned Sky Wyvern Mini-Boss every 4th kill (or 5th spawn if none active yet!)
    if (
      bosses.length > 0 &&
      !hasBossActive &&
      ((this._skyKillCount > 0 && this._skyKillCount % 4 === 0) || this._skySpawnCount === 4)
    ) {
      return bosses[0];
    }

    // 1st spawn = quick warm-up pest; 2nd spawn = guaranteed multi-hit monster so player meets them fast!
    if (this._skySpawnCount === 0 && pests.length > 0) {
      return pests[Math.floor(Math.random() * pests.length)];
    }
    if (this._skySpawnCount === 1 && monsters.length > 0) {
      return monsters[Math.floor(Math.random() * monsters.length)];
    }

    // Mix 55% multi-hit complex monsters and 45% fast 1-HP Nano Banana pests!
    const pickMonster = monsters.length > 0 && (pests.length === 0 || Math.random() < 0.55);
    const pool = pickMonster ? monsters : pests.length ? pests : this.skyCreatureSpecs;
    return pool[Math.floor(Math.random() * pool.length)];
  }

  _spawnSkyCreature(effectiveHeadingDeg) {
    if (!this.skyCreatureSpecs || !this.skyCreatureSpecs.length || !this.buddy.visible) return;
    const spec = this._pickNextSkyCreatureSpec();
    this._skySpawnCount += 1;
    const bx = this.buddy.position.x;
    const bz = this.buddy.position.z;

    const headRad = effectiveHeadingDeg * DEG2RAD;
    const fwdX = Math.sin(headRad);
    const fwdZ = -Math.cos(headRad);
    const rightX = Math.cos(headRad);
    const rightZ = Math.sin(headRad);

    const side = Math.random() < 0.5 ? -1 : 1;
    const lateral = side * (2.5 + Math.random() * 2.4);
    const ahead = 1.6 + Math.random() * 2.6;
    const spawnX = bx + rightX * lateral + fwdX * ahead;
    const spawnZ = bz + rightZ * lateral + fwdZ * ahead;
    const spawnY = (spec.tier === 'boss' ? 3.1 : 2.6) + Math.random() * 1.1;

    const group = new THREE.Group();
    group.position.set(spawnX, spawnY, spawnZ);

    const size = 1.28 * spec.scale;
    const spriteMat = new THREE.MeshBasicMaterial({
      map: spec.frames[0],
      transparent: true,
      alphaTest: 0.08,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const spriteMesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), spriteMat);
    group.add(spriteMesh);

    const ringMat = new THREE.MeshBasicMaterial({
      color: spec.tier === 'boss' ? 0xe52521 : 0xf4b400,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(
      new THREE.RingGeometry(size * 0.44, size * 0.52, 24),
      ringMat
    );
    ringMesh.position.z = -0.04;
    group.add(ringMesh);

    // Shimmering cobalt-gold magic shield bubble for the Sky Wyvern Boss!
    let shieldMesh = null;
    if (spec.mechanic === 'shield-boss') {
      const shieldMat = new THREE.MeshBasicMaterial({
        color: 0x3b82f6,
        transparent: true,
        opacity: 0.32,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      shieldMesh = new THREE.Mesh(new THREE.CircleGeometry(size * 0.58, 28), shieldMat);
      shieldMesh.position.z = 0.05;
      shieldMesh.visible = false;
      group.add(shieldMesh);
    }

    // Crisp floating comic HP bar above multi-hit monsters & bosses (hp > 1)
    let hpCanvas = null;
    let hpTex = null;
    let hpMesh = null;
    if (spec.hp > 1) {
      hpCanvas = document.createElement('canvas');
      hpCanvas.width = 160;
      hpCanvas.height = 42;
      hpTex = new THREE.CanvasTexture(hpCanvas);
      hpTex.colorSpace = THREE.SRGBColorSpace;
      const hpMat = new THREE.MeshBasicMaterial({
        map: hpTex,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      hpMesh = new THREE.Mesh(new THREE.PlaneGeometry(size * 0.78, size * 0.21), hpMat);
      hpMesh.position.set(0, size * 0.58, 0.06);
      group.add(hpMesh);
    }

    const creature = {
      id: this._skyNextId++,
      spec,
      group,
      spriteMesh,
      ringMesh,
      shieldMesh,
      hpCanvas,
      hpTex,
      hpMesh,
      hp: spec.hp,
      maxHp: spec.hp,
      pendingHits: 0,
      armorBroken: false,
      shieldActive: false,
      shieldTimer: 2.4, // Boss stays vulnerable first, then cycles shield!
      hitFlashTimer: 0,
      stunTimer: 0,
      blinkFadeTimer: 0,
      phase: 'swoop', // 'swoop' -> 'dive' -> 'retreat'
      phaseTimer: 0,
      swoopDuration: (spec.tier === 'boss' ? 4.4 : 3.0) + Math.random() * 1.6,
      orbitAngle: Math.atan2(spawnZ - bz, spawnX - bx),
      orbitDir: side,
      orbitRadius: (spec.tier === 'boss' ? 3.2 : 2.3) + Math.random() * 1.1,
      baseY: (spec.tier === 'boss' ? 2.5 : 2.0) + Math.random() * 0.7,
      bobPhase: Math.random() * Math.PI * 2,
      flapOffset: Math.random() * 10,
    };

    if (hpMesh) this._redrawMonsterHpBar(creature);
    this.skyCreatureGroup.add(group);
    this.skyCreatures.push(creature);

    if (spec.tier === 'boss' && typeof this.onBossSpawned === 'function') {
      this.onBossSpawned({ name: spec.name, maxHp: spec.hp });
    }
  }

  _updateSkyCreatures(dt, elapsed, effectiveHeadingDeg, paused = false) {
    if (paused || !this.buddy.visible || !this.skyCreatureSpecs) {
      if (this.skyCreatures.length > 0 && (!this.buddy.visible || paused)) {
        this._clearSkyCreatures();
      }
      return;
    }

    this._skySpawnCooldown -= dt;
    if (this._skySpawnCooldown <= 0 && this.skyCreatures.length < 3) {
      this._spawnSkyCreature(effectiveHeadingDeg);
      this._skySpawnCooldown = this.skyCreatures.length === 1 ? 3.8 : 5.4 + Math.random() * 2.4;
    }

    const bx = this.buddy.position.x;
    const bz = this.buddy.position.z;
    const cam = this._getActiveCamera();
    const camWorld = new THREE.Vector3();
    cam.getWorldPosition(camWorld);
    const camLocal = this.worldGroup.worldToLocal(camWorld.clone());

    for (let i = this.skyCreatures.length - 1; i >= 0; i--) {
      const c = this.skyCreatures[i];
      c.phaseTimer += dt;

      // Keep creatures close to Bibo if Bibo jumped far away
      const distFromBuddy = Math.hypot(c.group.position.x - bx, c.group.position.z - bz);
      if (distFromBuddy > 28) {
        this._disposeSkyCreature(c);
        this.skyCreatures.splice(i, 1);
        continue;
      }

      if (c.hitFlashTimer > 0) {
        c.hitFlashTimer = Math.max(0, c.hitFlashTimer - dt);
      }
      if (c.stunTimer > 0) {
        c.stunTimer = Math.max(0, c.stunTimer - dt);
      }
      if (c.blinkFadeTimer > 0) {
        c.blinkFadeTimer = Math.max(0, c.blinkFadeTimer - dt);
      }

      // Sky Wyvern Boss Shield Cycle (3.0s vulnerable <-> 1.6s shimmering magic shield!)
      if (c.spec.mechanic === 'shield-boss') {
        c.shieldTimer -= dt;
        if (c.shieldTimer <= 0) {
          c.shieldActive = !c.shieldActive;
          c.shieldTimer = c.shieldActive ? 1.65 : 3.1;
          if (c.shieldMesh) c.shieldMesh.visible = c.shieldActive;
          this._redrawMonsterHpBar(c);
        }
        if (c.shieldMesh && c.shieldActive) {
          c.shieldMesh.material.opacity = 0.24 + 0.14 * Math.sin(elapsed * 10);
          c.shieldMesh.scale.setScalar(1 + 0.05 * Math.sin(elapsed * 10));
        }
      }

      if (c.stunTimer > 0) {
        // Stunned wobble recoil after armor crack / boss hit
        c.spriteMesh.rotation.z = Math.sin(elapsed * 38) * 0.32;
      } else if (c.phase === 'swoop') {
        c.orbitAngle += dt * c.orbitDir * (0.95 + c.spec.speed * 0.2);
        const targetX = bx + Math.cos(c.orbitAngle) * c.orbitRadius;
        const targetZ = bz + Math.sin(c.orbitAngle) * c.orbitRadius;
        const targetY = c.baseY + Math.sin(elapsed * 3.4 + c.bobPhase) * 0.35;
        const lerpT = Math.min(1, dt * (c.spec.mechanic === 'dodge' ? 4.4 : 2.3));
        c.group.position.x += (targetX - c.group.position.x) * lerpT;
        c.group.position.y += (targetY - c.group.position.y) * lerpT;
        c.group.position.z += (targetZ - c.group.position.z) * lerpT;

        if (c.shieldActive) {
          c.ringMesh.material.color.setHex(0x3b82f6);
          c.ringMesh.material.opacity = 0.85;
          c.ringMesh.scale.setScalar(1.16 + 0.06 * Math.sin(elapsed * 10));
        } else {
          c.ringMesh.material.color.setHex(
            c.spec.mechanic === 'armor' && !c.armorBroken ? 0xd97706 : 0xf4b400
          );
          c.ringMesh.material.opacity = 0.44 + 0.22 * Math.sin(elapsed * 5 + c.bobPhase);
          c.ringMesh.scale.setScalar(1 + 0.06 * Math.sin(elapsed * 5 + c.bobPhase));
        }

        if (c.phaseTimer >= c.swoopDuration && !c.shieldActive) {
          c.phase = 'dive';
          c.phaseTimer = 0;
        }
      } else if (c.phase === 'dive') {
        const dx = bx - c.group.position.x;
        const dy = 1.25 - c.group.position.y;
        const dz = bz - c.group.position.z;
        const d3 = Math.hypot(dx, dy, dz);
        const step = Math.min(d3, c.spec.speed * 1.15 * dt);
        if (d3 > 0.01) {
          c.group.position.x += (dx / d3) * step;
          c.group.position.y += (dy / d3) * step;
          c.group.position.z += (dz / d3) * step;
        }

        // Urgent vermilion pulsing reticle while diving toward Bibo!
        c.ringMesh.material.color.setHex(0xff4d1a);
        c.ringMesh.material.opacity = 0.62 + 0.35 * Math.abs(Math.sin(elapsed * 14));
        c.ringMesh.scale.setScalar(1.06 + 0.14 * Math.sin(elapsed * 14));

        if (d3 <= 0.78) {
          // Creature bonked Bibo! Play full 4-frame Nano Banana hit sequence.
          this.buddyBonkTimer = 1.25;
          this.spawnCreaturePopBurst(bx, 1.35, bz);
          if (typeof this.onBiboBonked === 'function') {
            const bWorld = new THREE.Vector3();
            this.buddy.getWorldPosition(bWorld);
            bWorld.y += 1.2;
            const scr = this._projectToScreen(bWorld);
            this.onBiboBonked({
              creatureId: c.spec.id,
              creatureName: c.spec.name,
              sx: scr ? scr.sx : window.innerWidth * 0.5,
              sy: scr ? scr.sy : window.innerHeight * 0.5,
            });
          }
          c.phase = 'retreat';
          c.phaseTimer = 0;
          c.orbitAngle = Math.random() * Math.PI * 2;
        }
      } else {
        // 'retreat': zip giggling back up into the sky before another pass
        const targetX = bx + Math.cos(c.orbitAngle) * (c.orbitRadius + 1.6);
        const targetZ = bz + Math.sin(c.orbitAngle) * (c.orbitRadius + 1.6);
        const targetY = 3.2 + Math.sin(elapsed * 4 + c.bobPhase) * 0.25;
        const lerpT = Math.min(1, dt * 2.8);
        c.group.position.x += (targetX - c.group.position.x) * lerpT;
        c.group.position.y += (targetY - c.group.position.y) * lerpT;
        c.group.position.z += (targetZ - c.group.position.z) * lerpT;
        c.ringMesh.material.opacity = 0.35;
        if (c.phaseTimer >= 2.3) {
          c.phase = 'swoop';
          c.phaseTimer = 0;
          c.swoopDuration = 2.6 + Math.random() * 1.6;
        }
      }

      // 2-frame wing-flap cycle + hit-flash recoil + yokai blink fade + billboard facing camera
      const flapRate = c.phase === 'dive' ? c.spec.flapHz * 1.45 : c.spec.flapHz;
      const frameIdx = Math.floor((elapsed + c.flapOffset) * flapRate) % 2;
      const frameTex = c.spec.frames[frameIdx];
      if (c.spriteMesh.material.map !== frameTex) {
        c.spriteMesh.material.map = frameTex;
        c.spriteMesh.material.needsUpdate = true;
      }
      if (c.stunTimer <= 0) {
        c.spriteMesh.rotation.z =
          Math.sin(elapsed * 7 + c.bobPhase) * (c.phase === 'dive' ? 0.18 : 0.1);
      }
      const flashScale = c.hitFlashTimer > 0 ? 1 + (c.hitFlashTimer / 0.24) * 0.24 : 1;
      c.spriteMesh.scale.setScalar(flashScale);
      c.spriteMesh.material.color.setHex(c.hitFlashTimer > 0.08 ? 0xffe4b5 : 0xffffff);
      c.spriteMesh.material.opacity = c.blinkFadeTimer > 0 ? 1 - c.blinkFadeTimer / 0.48 : 1;
      c.group.lookAt(camLocal);
    }
  }

  _updateShotProjectiles(dt) {
    if (!this.shotProjectiles.length) return;
    const cam = this._getActiveCamera();
    const camWorld = new THREE.Vector3();
    cam.getWorldPosition(camWorld);
    const camLocal = this.worldGroup.worldToLocal(camWorld.clone());

    for (let i = this.shotProjectiles.length - 1; i >= 0; i--) {
      const p = this.shotProjectiles[i];
      p.life += dt;
      const t = Math.min(1, p.life / p.maxLife);
      p.group.position.lerpVectors(p.start, p.end, t);
      p.group.lookAt(camLocal);
      p.starMesh.rotation.z += dt * 22;
      const s = 1.2 - t * 0.45;
      p.group.scale.setScalar(s);
      p.starMesh.material.opacity = 1 - t * 0.35;
      p.coreMesh.material.opacity = 1 - t * 0.6;

      if (p.life >= p.maxLife) {
        this.projectileGroup.remove(p.group);
        p.starMesh.geometry.dispose();
        p.starMesh.material.dispose();
        p.coreMesh.geometry.dispose();
        p.coreMesh.material.dispose();
        this.shotProjectiles.splice(i, 1);
      }
    }
  }

  /**
   * Trigger a friendly wave & hop on your Duo partner's 3D buddy!
   */
  triggerPartnerWave() {
    this.partnerState.waveTimer = 2.4;
  }

  /**
   * Launch the choreographed Duo/Squad Meetup: Orange Bibo & next Bibo run together,
   * squish-hug, jump into a high-five, and explode with hand-inked hearts & confetti!
   */
  triggerDuoMeetup(partnerSnapshot = null) {
    if (this.duoMeetup.active) return;
    this.duoMeetup.active = true;
    this.duoMeetup.timer = 0;
    this.duoMeetup.impactFired = false;
    this.duoMeetup.burstCooldown = 0;
    this.duoMeetup.spot = null;
    this.duoMeetup.partnerSnapshot = partnerSnapshot ? { ...partnerSnapshot } : null;
    this.partnerState.revealed = true;
    this.partnerState.revealAnim = 1;
    this.partnerState.waveTimer = 4.0;
    this.buddyState.mode = 'celebrate';
    this.squadHopTimer = 2.6;
  }

  clearDuoMeetup() {
    this.duoMeetup.active = false;
    this.duoMeetup.timer = 0;
    this.duoMeetup.impactFired = false;
    this.duoMeetup.burstCooldown = 0;
    this.duoMeetup.spot = null;
    this.duoMeetup.partnerSnapshot = null;
  }

  _getSquadFollowerFrames(slotIdx) {
    // Bibo #2 (slotIdx 0) is always iconic Blue Bibo; #3+ showcase Matcha, Gold, Sakura, Manga!
    if (slotIdx === 0 && this.spriteSets && this.spriteSets.partner) {
      const p = this.spriteSets.partner;
      return { walk: [p.walkA, p.walkB], idle: [p.wait], cheer: [p.cheer] };
    }
    const skinOrder = ['skin-courier', 'skin-matcha', 'skin-gold', 'skin-sakura', 'skin-manga'];
    const skinId = skinOrder[(slotIdx - 1) % skinOrder.length];
    const animSet = getAnimatedSpriteSet(skinId);
    if (animSet) {
      const key = `squad-frames-${skinId}`;
      if (!this._wardrobeTexCache.has(key)) {
        const makeTex = (canvas) => {
          const t = new THREE.CanvasTexture(canvas);
          t.colorSpace = THREE.SRGBColorSpace;
          t.needsUpdate = true;
          return t;
        };
        const walk = (animSet.walk || [animSet.walkA, animSet.walkB]).filter(Boolean).map(makeTex);
        const idle = (animSet.idle || [animSet.wait]).filter(Boolean).map(makeTex);
        const cheer = (Array.isArray(animSet.cheer) ? animSet.cheer : [animSet.cheer])
          .filter(Boolean)
          .map(makeTex);
        this._wardrobeTexCache.set(key, { walk, idle, cheer });
      }
      return this._wardrobeTexCache.get(key);
    }
    if (this.spriteSets && this.spriteSets.partner) {
      const p = this.spriteSets.partner;
      return { walk: [p.walkA, p.walkB], idle: [p.wait], cheer: [p.cheer] };
    }
    return null;
  }

  _ensureSquadFollowerMesh(slotIdx) {
    while (this.squadFollowersPool.length <= slotIdx) {
      const idx = this.squadFollowersPool.length;
      const g = new THREE.Group();
      g.visible = false;

      const ringColors = [0x2155cd, 0x1f6e43, 0xf4b400, 0xff6b9d, 0x7c3aed, 0x0ea5a4, 0xff4d1a];
      const ringColor = ringColors[idx % ringColors.length];
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.32, 0.44, 20),
        new THREE.MeshBasicMaterial({
          color: ringColor,
          transparent: true,
          opacity: 0.55,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.03;
      g.add(ring);

      const pivot = new THREE.Group();
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        alphaTest: 0.05,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.42, 1.42), mat);
      mesh.position.y = 0.71;
      pivot.add(mesh);
      g.add(pivot);

      g.userData = { pivot, mesh, ring, pos: null, walkCycle: idx * 1.1 };
      this.squadGroup.add(g);
      this.squadFollowersPool.push(g);
    }
    return this.squadFollowersPool[slotIdx];
  }

  _updateSquadFollowers(playerPos, renderOriginPos, squadFollowers, dt, elapsed) {
    const list = Array.isArray(squadFollowers) ? squadFollowers.slice(0, 8) : [];
    if (this.squadHopTimer > 0) {
      this.squadHopTimer = Math.max(0, this.squadHopTimer - dt);
    }

    if (!list.length || !this.buddy.visible || !playerPos || !renderOriginPos) {
      for (const m of this.squadFollowersPool) m.visible = false;
      return;
    }

    const buddyX = this.buddy.position.x;
    const buddyZ = this.buddy.position.z;
    const trailAngle = this.buddyState.yaw || 0;
    const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);

    for (let i = 0; i < this.squadFollowersPool.length; i++) {
      if (i >= list.length) {
        this.squadFollowersPool[i].visible = false;
      }
    }

    for (let i = 0; i < list.length; i++) {
      const follower = this._ensureSquadFollowerMesh(i);
      const ud = follower.userData;
      const member = list[i];

      // Cute V-formation / conga trail behind Orange Bibo!
      const row = Math.floor(i / 2) + 1;
      const side = i % 2 === 0 ? 1 : -1;
      const backDist = 1.45 * row;
      const sideDist = (0.95 + (row - 1) * 0.35) * side;

      const desiredX = buddyX - Math.sin(trailAngle) * backDist + Math.cos(trailAngle) * sideDist;
      const desiredZ = buddyZ - Math.cos(trailAngle) * backDist - Math.sin(trailAngle) * sideDist;

      if (!ud.pos) {
        ud.pos = { x: desiredX, z: desiredZ };
      } else {
        const dx = desiredX - ud.pos.x;
        const dz = desiredZ - ud.pos.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 28) {
          ud.pos.x = desiredX;
          ud.pos.z = desiredZ;
        } else if (dist > 0.14) {
          const rate = Math.min(1, dt * (3.2 - Math.min(0.9, i * 0.1)));
          ud.pos.x += dx * rate;
          ud.pos.z += dz * rate;
          ud.walkCycle += dt * 10.5;
        }
      }

      const frames = this._getSquadFollowerFrames(i);
      if (frames) {
        const pick = (arr, rate) => arr[Math.floor((elapsed + i * 0.25) * rate) % arr.length];
        const tex =
          this.squadHopTimer > 0.1 || this.duoMeetup.active
            ? pick(frames.cheer, 4.8)
            : this.buddyState.mode === 'walk'
              ? pick(frames.walk, frames.walk.length > 2 ? 6.8 : 2.6)
              : pick(frames.idle, 2.2);
        if (ud.mesh.material.map !== tex) {
          ud.mesh.material.map = tex;
          ud.mesh.material.needsUpdate = true;
        }
      }

      if (member && typeof member.colorHex === 'number') {
        ud.ring.material.color.setHex(member.colorHex);
      }

      const facePlayerYaw = Math.atan2(playerLocal.east - ud.pos.x, -playerLocal.north - ud.pos.z);
      follower.visible = true;
      follower.position.set(ud.pos.x, 0, ud.pos.z);
      follower.rotation.y = facePlayerYaw;

      const distFromPlayer = Math.hypot(playerLocal.east - ud.pos.x, -playerLocal.north - ud.pos.z);
      const scale = Math.min(1.55, Math.max(0.88, 0.88 + distFromPlayer / 38));
      follower.scale.setScalar(scale);

      const hopLift =
        this.squadHopTimer > 0
          ? Math.abs(Math.sin((this.squadHopTimer / 0.65) * Math.PI + i * 0.4)) * 0.36
          : 0;
      const bounce = Math.abs(Math.sin(elapsed * 4.8 + i * 0.9)) * 0.11;
      const squish = Math.sin(elapsed * 4.8 + i * 0.9) * 0.045;
      ud.pivot.position.y = bounce + hopLift;
      ud.pivot.rotation.z = Math.sin(elapsed * 4.4 + i) * 0.08;
      ud.pivot.scale.set(1 + squish, 1 - squish, 1);
    }
  }

  /**
   * Big celebratory burst of hand-inked confetti ribbons, hearts, stars, and a "HIGH 5!" comic sticker!
   */
  spawnMeetupConfettiBurst(east, north, includeSticker = true) {
    if (includeSticker) {
      const stickerMat = new THREE.MeshBasicMaterial({
        map: this.propTex.burstHighFive,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const stickerMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.55, 1.55), stickerMat);
      stickerMesh.position.set(east, 2.05, -north);
      this.particleGroup.add(stickerMesh);
      this.particles.push({
        mesh: stickerMesh,
        vx: 0,
        vy: 1.85,
        vz: 0,
        gravity: 0.65,
        spin: 0,
        isBillboard: true,
        life: 0,
        maxLife: 1.75,
      });
    }

    const textures = [
      this.propTex.burstConfettiBlaze,
      this.propTex.burstConfettiGold,
      this.propTex.burstConfettiCobalt,
      this.propTex.burstConfettiPaper,
      this.propTex.burstStarGold,
      this.propTex.burstStarBlaze,
      this.propTex.burstStarCobalt,
      this.propTex.burstHeart,
    ];

    // Floating hearts rising from the hug!
    for (let h = 0; h < 6; h++) {
      const mat = new THREE.MeshBasicMaterial({
        map: this.propTex.burstHeart,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const size = 0.42 + Math.random() * 0.24;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
      mesh.position.set(east + (Math.random() - 0.5) * 0.7, 1.45, -north + (Math.random() - 0.5) * 0.7);
      const ang = Math.random() * Math.PI * 2;
      const spd = 0.5 + Math.random() * 1.1;
      this.particleGroup.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(ang) * spd,
        vy: 2.0 + Math.random() * 1.6,
        vz: Math.sin(ang) * spd,
        gravity: 0.95,
        spin: (Math.random() - 0.5) * 2.5,
        isBillboard: true,
        life: 0,
        maxLife: 1.6 + Math.random() * 0.5,
      });
    }

    // Lush fountain of colorful paper confetti & comic stars
    const count = includeSticker ? 34 : 20;
    for (let i = 0; i < count; i++) {
      const tex = textures[i % textures.length];
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const size = 0.28 + Math.random() * 0.24;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
      mesh.position.set(east, 1.55, -north);
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const speed = 1.6 + Math.random() * 4.4;
      this.particleGroup.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(angle) * speed,
        vy: 3.1 + Math.random() * 4.2,
        vz: Math.sin(angle) * speed,
        gravity: 5.4,
        spin: (Math.random() - 0.5) * 11,
        isBillboard: true,
        life: 0,
        maxLife: 1.25 + Math.random() * 0.65,
      });
    }
  }

  /**
   * Choreographed Duo Meetup: Orange Bibo and Blue Bibo scurry together, squish-hug,
   * jump into a synced high-five, and burst with hand-inked hearts & confetti!
   */
  _updateDuoMeetupAnimation(playerPos, renderOriginPos, partner, dt, elapsed) {
    const dm = this.duoMeetup;
    dm.timer += dt;

    const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);

    // Lock the meetup center spot right where Blue Bibo is (or ~4.2m in front of player)
    if (!dm.spot) {
      if (this.partnerState.pos) {
        dm.spot = { lat: this.partnerState.pos.lat, lng: this.partnerState.pos.lng };
      } else if (partner && partner.hasGps && typeof partner.lat === 'number') {
        dm.spot = { lat: partner.lat, lng: partner.lng };
      } else if (this.buddyState.pos) {
        dm.spot = { lat: this.buddyState.pos.lat, lng: this.buddyState.pos.lng };
      } else {
        dm.spot = offsetLatLng(playerPos, 0, 4.2);
      }
    }

    const spotEnu = latLngToLocalENU(renderOriginPos, dm.spot);
    let midX = spotEnu.east;
    let midZ = -spotEnu.north;
    let distFromPlayer = Math.hypot(midX - playerLocal.east, midZ + playerLocal.north);

    // Keep the hug/high-five nicely framed ~3.4m away if players are standing right on top of each other
    if (distFromPlayer < 2.6) {
      const dirX = distFromPlayer > 0.1 ? (midX - playerLocal.east) / distFromPlayer : 0;
      const dirZ = distFromPlayer > 0.1 ? (midZ + playerLocal.north) / distFromPlayer : -1;
      midX = playerLocal.east + dirX * 3.4;
      midZ = -playerLocal.north + dirZ * 3.4;
      distFromPlayer = 3.4;
    }

    // Horizontal axis perpendicular to the camera-to-meetup line so BOTH Bibos face the player side-by-side!
    const toPlayerX = playerLocal.east - midX;
    const toPlayerZ = -playerLocal.north - midZ;
    const facePlayerYaw = Math.atan2(toPlayerX, toPlayerZ);
    const len = Math.hypot(toPlayerX, toPlayerZ) || 1;
    // Right vector relative to the viewer looking at the meetup spot (F x Up)
    const rightX = toPlayerZ / len;
    const rightZ = -toPlayerX / len;

    // Phase 1 (0..0.95s): Run excitedly toward each other (sep 2.4m -> 0.56m)
    // Phase 2 (0.95..3.9s): Squishy hug + joyful high-five jump + confetti bursts!
    // Phase 3 (3.9s+): Side-by-side happy celebratory dance!
    const runT = Math.min(1, dm.timer / 0.95);
    const easeOut = 1 - (1 - runT) * (1 - runT);

    let halfSep = 1.35 * (1 - easeOut) + 0.44 * easeOut;
    let hugLean = 0;
    let jumpY = 0;
    let squishX = 0;
    let squishY = 0;
    let useCheer = false;

    if (dm.timer < 0.95) {
      // Scurrying toward each other!
      const waddle = Math.abs(Math.sin(dm.timer * 15));
      jumpY = waddle * 0.18;
      hugLean = Math.sin(dm.timer * 15) * 0.12;
      squishX = (1 - waddle) * 0.08;
      squishY = -(1 - waddle) * 0.06;
    } else {
      // Trigger the BIG impact confetti + "HIGH 5!" sticker the instant they meet!
      if (!dm.impactFired) {
        dm.impactFired = true;
        dm.burstCooldown = 0.72;
        this.spawnMeetupConfettiBurst(midX, -midZ, true);
      } else {
        dm.burstCooldown -= dt;
        if (dm.burstCooldown <= 0) {
          // Frequent bursts during the hug/high-five, gentle celebratory bursts after
          dm.burstCooldown = dm.timer < 4.2 ? 0.75 : 1.65;
          this.spawnMeetupConfettiBurst(midX, -midZ, false);
        }
      }

      const celebT = dm.timer - 0.95;
      // Cycle between Squish-Hug (0..1.1s) and High-Five Jump (1.1..2.1s)!
      const cycle = celebT % 2.2;
      if (cycle < 1.05) {
        // SQUISHY HUG! Lean inward toward each other, bodies press cozy close!
        const hugPulse = Math.sin((cycle / 1.05) * Math.PI);
        halfSep = 0.44 - hugPulse * 0.16;
        hugLean = 0.24 * hugPulse; // Orange leans right, Blue leans left into the hug!
        jumpY = Math.abs(Math.sin(celebT * 8)) * 0.06;
        squishX = 0.12 * hugPulse;
        squishY = -0.09 * hugPulse;
        useCheer = false;
      } else {
        // HIGH-FIVE JUMP! Spring up high together clapping paws!
        const hopPhase = (cycle - 1.05) / 1.15;
        const arc = Math.sin(hopPhase * Math.PI);
        halfSep = 0.44 - arc * 0.08;
        hugLean = -0.1 * arc; // Joyful outward cheer tilt at peak!
        jumpY = arc * 0.48;
        squishX = -0.08 * arc;
        squishY = 0.1 * arc;
        useCheer = true;
      }
    }

    const scale = Math.min(1.85, Math.max(1.0, 1.0 + distFromPlayer / 38));

    // Position Orange Bibo on the left (-right) and Blue Bibo on the right (+right)
    const orangeX = midX - rightX * halfSep;
    const orangeZ = midZ - rightZ * halfSep;
    const blueX = midX + rightX * halfSep;
    const blueZ = midZ + rightZ * halfSep;

    this.buddy.visible = true;
    this.buddy.position.set(orangeX, 0, orangeZ);
    this.buddy.scale.setScalar(scale);

    this.partnerBuddy.visible = true;
    this.partnerBuddy.position.set(blueX, 0, blueZ);
    this.partnerBuddy.scale.setScalar(scale);
    this.partnerBeam.visible = false;

    const applyPose = (buddyObj, sideSign) => {
      // sideSign: -1 for Orange (on left, leans +Z/right into hug), +1 for Blue (on right, leans -Z/left into hug)
      const ud = buddyObj.userData;
      const { rig, spritePivot, spriteMesh, spriteFrames, leftLeg, rightLeg, leftArm, rightArm, head, marker, groundRing } = ud;

      if (spriteFrames && spritePivot.visible) {
        const pick = (v, rate) =>
          Array.isArray(v) ? v[Math.floor(elapsed * rate) % v.length] : v;
        buddyObj.rotation.y = facePlayerYaw;
        let tex;
        if (dm.timer < 0.95) {
          tex = spriteFrames.walk
            ? pick(spriteFrames.walk, spriteFrames.walk.length > 2 ? 9 : 5)
            : Math.floor(elapsed * 5) % 2 === 0
              ? spriteFrames.walkA
              : spriteFrames.walkB;
        } else {
          tex = useCheer
            ? pick(spriteFrames.cheer, 5)
            : pick(spriteFrames.idle || spriteFrames.wait, 2.5);
        }
        if (spriteMesh.material.map !== tex) {
          spriteMesh.material.map = tex;
          spriteMesh.material.needsUpdate = true;
        }
        // Flip Orange to face right and Blue to face left while running/hugging!
        const flipX = dm.timer < 0.95 ? -sideSign : 1;
        spritePivot.position.y = jumpY;
        spritePivot.rotation.z = sideSign * hugLean;
        spritePivot.scale.set(flipX * (1 + squishX), 1 + squishY, 1);
      } else {
        buddyObj.rotation.y = facePlayerYaw;
        rig.position.y = jumpY;
        rig.rotation.z = sideSign * hugLean;
        rig.scale.set(1 + squishX, 1 + squishY, 1 + squishX);
        leftLeg.rotation.x = dm.timer < 0.95 ? Math.sin(dm.timer * 15) * 0.6 : 0;
        rightLeg.rotation.x = -leftLeg.rotation.x;
        // Raise inner arm for high-five or wrap both arms forward for hug!
        leftArm.rotation.z = useCheer ? -2.5 : -0.9;
        rightArm.rotation.z = useCheer ? 2.5 : 0.9;
        leftArm.rotation.x = useCheer ? 0 : 0.85;
        rightArm.rotation.x = useCheer ? 0 : 0.85;
        head.rotation.y = sideSign * -0.25;
      }

      marker.position.y = 2.08 + jumpY + Math.sin(elapsed * 5 + sideSign) * 0.08;
      marker.rotation.y = elapsed * 3.2 * -sideSign;
      marker.scale.setScalar(1.35);
      groundRing.scale.setScalar(1.2 + Math.sin(elapsed * 6) * 0.14);
    };

    applyPose(this.buddy, -1);
    applyPose(this.partnerBuddy, 1);
  }

  _updatePartnerBuddy(playerPos, renderOriginPos, partner, goldenBeacon, waypoints, dt, elapsed) {
    if (!partner || !playerPos || !renderOriginPos) {
      this.partnerBuddy.visible = false;
      this.partnerBeam.visible = false;
      this.partnerState.pos = null;
      this.partnerState.revealed = false;
      this.partnerState.revealAnim = 0;
      return;
    }

    const ps = this.partnerState;

    // Detect live steps taken by partner to drive their chubby waddle animation!
    if (typeof partner.steps === 'number' && partner.steps > ps.lastSteps) {
      ps.strideEnergy = Math.min(2.2, ps.strideEnergy + (partner.steps - ps.lastSteps) * 0.75);
      ps.lastSteps = partner.steps;
    } else if (typeof partner.steps === 'number' && partner.steps < ps.lastSteps) {
      ps.lastSteps = partner.steps;
    }
    ps.strideEnergy = Math.max(0, ps.strideEnergy - dt * 0.85);
    if (ps.waveTimer > 0) ps.waveTimer = Math.max(0, ps.waveTimer - dt);

    // PRIVACY: Blue Bibo ALWAYS stands at the shared PUBLIC Golden Beacon (never a player's private GPS!)
    let targetGps = null;
    if (goldenBeacon && typeof goldenBeacon.lat === 'number' && typeof goldenBeacon.lng === 'number') {
      targetGps = { lat: goldenBeacon.lat, lng: goldenBeacon.lng };
    } else if (waypoints && waypoints.length > 0) {
      const endWp = waypoints[waypoints.length - 1];
      targetGps = { lat: endWp.lat, lng: endWp.lng };
    }

    if (!targetGps) {
      this.partnerBuddy.visible = false;
      this.partnerBeam.visible = false;
      ps.pos = null;
      ps.revealed = false;
      ps.revealAnim = 0;
      return;
    }

    let desiredYaw = ps.yaw;
    let isMoving = ps.strideEnergy > 0.15;

    if (!ps.pos) {
      ps.pos = { lat: targetGps.lat, lng: targetGps.lng };
    } else {
      const dMoved = haversineDistance(ps.pos, targetGps);
      if (dMoved > 0.35 && partner.hasGps) isMoving = true;
      const prevEnu = latLngToLocalENU(ps.pos, targetGps);
      if (dMoved > 0.5 && partner.hasGps) {
        desiredYaw = Math.atan2(prevEnu.east, -prevEnu.north);
      }
      const blend = Math.min(1, dt * 3.5);
      ps.pos.lat += (targetGps.lat - ps.pos.lat) * blend;
      ps.pos.lng += (targetGps.lng - ps.pos.lng) * blend;
    }

    const enu = latLngToLocalENU(renderOriginPos, ps.pos);
    const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);
    const relE = enu.east - playerLocal.east;
    const relN = enu.north - playerLocal.north;
    let distFromPlayer = Math.hypot(relE, relN);

    // Blue Bibo stays HIDDEN until Orange Bibo actually gets close and finds Blue Bibo!
    const buddyDistToPartner = this.buddyState.pos
      ? haversineDistance(this.buddyState.pos, ps.pos)
      : distFromPlayer;
    const revealRadius = ps.revealed ? 30 : 22;
    const playerRadius = ps.revealed ? 40 : 32;
    if (buddyDistToPartner > revealRadius || distFromPlayer > playerRadius) {
      this.partnerBuddy.visible = false;
      this.partnerBeam.visible = false;
      ps.revealed = false;
      ps.revealAnim = 0;
      return;
    }

    let bx = enu.east;
    let bz = -enu.north;

    if (distFromPlayer < 2.2) {
      // Avoid clipping inside the camera if two devices share identical indoor GPS
      const ang = ((partner.heading || 0) * Math.PI) / 180;
      bx = playerLocal.east + Math.sin(ang) * 2.6;
      bz = -playerLocal.north - Math.cos(ang) * 2.6;
      distFromPlayer = 2.6;
    }

    if (!ps.revealed) {
      ps.revealed = true;
      ps.revealAnim = 0.01;
      ps.waveTimer = Math.max(ps.waveTimer, 2.6);
      this.buddyState.hopTimer = 0.65;
      this.spawnCollectionBurst(bx, -bz);
      if (this.onPartnerFound) this.onPartnerFound(partner);
    }
    if (ps.revealAnim < 1) {
      ps.revealAnim = Math.min(1, ps.revealAnim + dt * 2.4);
    }
    this.partnerBeam.visible = distFromPlayer > 12;
    if (typeof partner.colorHex === 'number' && this.partnerBeam.material) {
      this.partnerBeam.material.color.setHex(partner.colorHex);
    }

    // Face toward the player when waiting or waving!
    if (ps.waveTimer > 0 || !isMoving) {
      desiredYaw = Math.atan2(playerLocal.east - bx, -playerLocal.north - bz);
    }

    const yawDiff = Math.atan2(
      Math.sin(desiredYaw - ps.yaw),
      Math.cos(desiredYaw - ps.yaw)
    );
    ps.yaw += yawDiff * Math.min(1, dt * 8);

    this.partnerBuddy.visible = true;
    this.partnerBuddy.position.set(bx, 0, bz);

    // Elastic pop-in scale when Orange Bibo first spots Blue Bibo!
    const popEase = ps.revealAnim < 1
      ? Math.sin(ps.revealAnim * Math.PI * 0.5) * (1 + Math.sin(ps.revealAnim * Math.PI) * 0.25)
      : 1;
    const distScale = Math.min(2.1, Math.max(0.95, 0.95 + distFromPlayer / 40)) * popEase;
    this.partnerBuddy.scale.setScalar(distScale);

    const {
      rig,
      spritePivot,
      spriteMesh,
      spriteFrames,
      leftLeg,
      rightLeg,
      leftArm,
      rightArm,
      head,
      marker,
      groundRing,
    } = this.partnerBuddy.userData;

    if (spriteFrames && spritePivot.visible) {
      // Paper-Mario 2D Cobalt Partner Bibo sprite!
      const facePlayerYaw = Math.atan2(playerLocal.east - bx, -playerLocal.north - bz);
      this.partnerBuddy.rotation.y = facePlayerYaw;

      let tex = spriteFrames.wait;
      if (ps.waveTimer > 0) {
        tex = Math.floor(elapsed * 3.5) % 2 === 0 ? spriteFrames.cheer : spriteFrames.wait;
        const bounce = Math.abs(Math.sin(elapsed * 6.5));
        spritePivot.position.y = bounce * 0.28;
        spritePivot.rotation.z = Math.sin(elapsed * 6.5) * 0.1;
        spritePivot.scale.set(1 + (1 - bounce) * 0.08, 1 - (1 - bounce) * 0.06, 1);
        marker.scale.setScalar(1.35);
        groundRing.scale.setScalar(1.2);
      } else if (isMoving) {
        ps.walkCycle += dt * (ps.strideEnergy > 0.15 ? 11.5 : 9.8);
        tex = Math.floor(elapsed * 1.9 + 0.5) % 2 === 0 ? spriteFrames.walkA : spriteFrames.walkB;
        const relMoveYaw = Math.atan2(
          Math.sin(ps.yaw - facePlayerYaw),
          Math.cos(ps.yaw - facePlayerYaw)
        );
        const flipX = relMoveYaw < 0 ? -1 : 1;
        const bounce = Math.abs(Math.sin(ps.walkCycle));
        const squish = (1 - bounce) * 0.07;
        spritePivot.position.y = bounce * 0.13;
        spritePivot.rotation.z = Math.sin(ps.walkCycle) * 0.11;
        spritePivot.scale.set(flipX * (1 + squish), 1 - squish, 1);
        marker.scale.setScalar(0.95);
        groundRing.scale.setScalar(1);
      } else {
        tex = spriteFrames.wait;
        const squish = Math.sin(elapsed * 3.8 + 1.2) * 0.045;
        spritePivot.position.y = Math.abs(Math.sin(elapsed * 3.2)) * 0.06;
        spritePivot.rotation.z = Math.sin(elapsed * 3.8 + 1.2) * 0.06;
        spritePivot.scale.set(1 + squish, 1 - squish, 1);
        marker.scale.setScalar(0.9);
        groundRing.scale.setScalar(1);
      }

      if (spriteMesh.material.map !== tex) {
        spriteMesh.material.map = tex;
        spriteMesh.material.needsUpdate = true;
      }

      marker.position.y = 2.02 + Math.sin(elapsed * 3.8 + 1) * 0.1;
      marker.rotation.y = -elapsed * 2.6;
      return;
    }

    this.partnerBuddy.rotation.y = ps.yaw;

    if (ps.waveTimer > 0) {
      const bounce = Math.abs(Math.sin(elapsed * 6.5));
      leftLeg.rotation.x *= 0.8;
      rightLeg.rotation.x *= 0.8;
      leftArm.rotation.z = -2.4 - Math.sin(elapsed * 10) * 0.3;
      rightArm.rotation.z = 2.4 + Math.sin(elapsed * 10) * 0.3;
      rig.position.y = bounce * 0.28;
      rig.rotation.z = Math.sin(elapsed * 6.5) * 0.1;
      rig.scale.set(1 + (1 - bounce) * 0.08, 1 - (1 - bounce) * 0.06, 1 + (1 - bounce) * 0.08);
      marker.scale.setScalar(1.35);
      groundRing.scale.setScalar(1.2);
    } else if (isMoving) {
      ps.walkCycle += dt * (ps.strideEnergy > 0.15 ? 12.5 : 10.2);
      const swing = Math.sin(ps.walkCycle) * 0.62;
      const bounce = Math.abs(Math.sin(ps.walkCycle));
      leftLeg.rotation.x = swing;
      rightLeg.rotation.x = -swing;
      leftArm.rotation.x = -swing * 0.7;
      rightArm.rotation.x = swing * 0.7;
      leftArm.rotation.z = -0.36;
      rightArm.rotation.z = 0.36;
      rig.position.y = bounce * 0.1;
      rig.rotation.z = Math.sin(ps.walkCycle) * 0.14;
      rig.scale.set(1 + (1 - bounce) * 0.06, 1 - (1 - bounce) * 0.05, 1 + (1 - bounce) * 0.06);
      head.rotation.y = Math.sin(ps.walkCycle * 0.5) * 0.1;
      marker.scale.setScalar(0.95);
      groundRing.scale.setScalar(1);
    } else {
      const squish = Math.sin(elapsed * 3.8 + 1.2) * 0.04;
      leftLeg.rotation.x *= 0.85;
      rightLeg.rotation.x *= 0.85;
      leftArm.rotation.x *= 0.85;
      rightArm.rotation.x *= 0.85;
      leftArm.rotation.z = -0.34;
      rightArm.rotation.z = 0.34;
      rig.position.y = Math.abs(Math.sin(elapsed * 3.2)) * 0.05;
      rig.rotation.z = 0;
      rig.scale.set(1 + squish, 1 - squish, 1 + squish);
      marker.scale.setScalar(0.9);
      groundRing.scale.setScalar(1);
    }

    marker.position.y = 2.02 + Math.sin(elapsed * 3.8 + 1) * 0.1;
    marker.rotation.y = -elapsed * 2.6;
  }

  _updateCheckinPoseBuddy(headingDeg, elapsed, isXR = false) {
    // Keep Bibo posing front-and-center in the viewfinder during vertical alignment + SNAP BIBO,
    // working cleanly in both WebXR 6DoF and standard Camera+Canvas mode!
    this.buddyState.pos = null;
    this.buddy.visible = true;

    if (isXR) {
      const xrCam = this.renderer.xr.getCamera(this.camera);
      const srcCam = xrCam && xrCam.cameras && xrCam.cameras[0] ? xrCam.cameras[0] : xrCam;
      srcCam.updateMatrixWorld(true);
      this.worldGroup.updateMatrixWorld(true);
      const worldPos = new THREE.Vector3(0, -0.78, -3.0).applyMatrix4(srcCam.matrixWorld);
      const camWorldPos = new THREE.Vector3().setFromMatrixPosition(srcCam.matrixWorld);
      const localPos = this.worldGroup.worldToLocal(worldPos.clone());
      const localCam = this.worldGroup.worldToLocal(camWorldPos.clone());
      this.buddy.position.copy(localPos);
      this.buddy.rotation.set(0, Math.atan2(localCam.x - localPos.x, localCam.z - localPos.z), 0);
    } else {
      this.camera.updateMatrixWorld();
      const pos = new THREE.Vector3(0, -0.78, -3.0)
        .applyQuaternion(this.camera.quaternion)
        .add(this.camera.position);
      this.buddy.position.copy(pos);
      this.buddy.rotation.set(0, -headingDeg * DEG2RAD, 0);
    }

    const chonkMult = this.easterState.megaChonk ? 1.55 : 1.0;
    this.buddy.scale.setScalar(1.18 * chonkMult);

    const { spritePivot, spriteMesh, spriteFrames, marker, groundRing, hatOverlay } =
      this.buddy.userData;
    if (spriteFrames && spritePivot && spritePivot.visible) {
      const pick = (v, rate) =>
        Array.isArray(v) ? v[Math.floor(elapsed * rate) % v.length] : v;
      const tex = pick(spriteFrames.cheer || spriteFrames.idle || spriteFrames.wait, 2.8);
      const bounce = Math.abs(Math.sin(elapsed * 4.2));
      spritePivot.position.y = bounce * 0.14;
      spritePivot.rotation.z = Math.sin(elapsed * 4.2) * 0.08;
      spritePivot.scale.set(1 + (1 - bounce) * 0.05, 1 - (1 - bounce) * 0.04, 1);
      if (spriteMesh && spriteMesh.material.map !== tex) {
        spriteMesh.material.map = tex;
        spriteMesh.material.needsUpdate = true;
      }
    }
    if (hatOverlay && hatOverlay.visible) {
      const baseY = this._equippedHatId === 'hat-kitsune' ? 1.54 : 1.64;
      hatOverlay.position.y = baseY + Math.sin(elapsed * 5.5) * 0.025;
      hatOverlay.rotation.z = Math.sin(elapsed * 4.5) * 0.06;
    }
    if (marker) {
      marker.position.y = 2.02 + Math.sin(elapsed * 3.8) * 0.1;
      marker.rotation.y = elapsed * 2.6;
      marker.scale.setScalar(1.15);
    }
    if (groundRing) {
      groundRing.scale.setScalar(1.08 + Math.sin(elapsed * 4.5) * 0.12);
    }
  }

  _updateTrailBuddy(playerPos, renderOriginPos, waypoints, activeIndex, dt, elapsed) {
    const hasTrail =
      playerPos && renderOriginPos && waypoints && waypoints.length > 0;
    if (!hasTrail) {
      this.buddy.visible = false;
      this.buddyState.pos = null;
      return;
    }

    const st = this.buddyState;
    const lastIdx = waypoints.length - 1;
    const trailSig = `${waypoints.length}:${waypoints[lastIdx].lat.toFixed(5)},${waypoints[lastIdx].lng.toFixed(5)}`;
    const trailFinished = activeIndex >= waypoints.length;

    // Spawn buddy ~4.5m ahead of player along the path on a new trail (or if very far away)
    if (
      !st.pos ||
      st.trailSig !== trailSig ||
      haversineDistance(playerPos, st.pos) > 45
    ) {
      st.trailSig = trailSig;
      st.wpIdx = Math.min(activeIndex, lastIdx);
      const firstTarget = waypoints[st.wpIdx];
      const enu = latLngToLocalENU(playerPos, firstTarget);
      const dist = Math.hypot(enu.east, enu.north);
      const lead = Math.min(3.6, Math.max(2.2, dist * 0.4));
      if (dist > 0.5) {
        st.pos = offsetLatLng(
          playerPos,
          (enu.east / dist) * lead,
          (enu.north / dist) * lead
        );
        st.yaw = Math.atan2(enu.east, -enu.north);
      } else {
        st.pos = offsetLatLng(playerPos, 0, 3.5);
        st.yaw = Math.PI;
      }
      st.mode = 'walk';
    }

    if (st.wpIdx < activeIndex && activeIndex <= lastIdx) {
      st.wpIdx = activeIndex;
    }

    const distToPlayer = haversineDistance(playerPos, st.pos);
    const targetWp = waypoints[Math.min(st.wpIdx, lastIdx)];
    const distToTarget = haversineDistance(st.pos, targetWp);

    // Advance buddy to subsequent waypoint as it walks along the path
    if (!trailFinished && distToTarget < 1.8 && st.wpIdx < lastIdx) {
      st.wpIdx++;
    }

    const currentTarget = waypoints[Math.min(st.wpIdx, lastIdx)];
    const atFinalGoal = st.wpIdx >= lastIdx && haversineDistance(st.pos, currentTarget) < 2.2;

    // State transitions with clean hysteresis (walk ahead -> wait for player -> catch up -> resume!)
    const waitDist = this.easterState.sunrisePace ? 6.5 : 11.0;
    const resumeDist = this.easterState.sunrisePace ? 4.4 : 7.2;
    if (trailFinished) {
      st.mode = 'celebrate';
    } else if (atFinalGoal) {
      st.mode = 'wait';
    } else if (st.mode === 'walk' && distToPlayer > waitDist) {
      st.mode = 'wait';
    } else if (st.mode === 'wait' && distToPlayer < resumeDist) {
      st.mode = 'walk';
      st.hopTimer = 0.42; // Happy hop when you catch up!
    }

    let desiredYaw = st.yaw;
    let isMoving = false;

    if (st.mode === 'walk') {
      const toWp = latLngToLocalENU(st.pos, currentTarget);
      const segDist = Math.hypot(toWp.east, toWp.north);
      if (segDist > 0.3) {
        // Pace comfortably ahead: brisk jog when player is close, relaxed stroll when further ahead
        const speed = this.easterState.sunrisePace
          ? 1.15
          : distToPlayer < 5.5
            ? 2.4
            : 1.55;
        const step = Math.min(segDist, speed * dt);
        st.pos = offsetLatLng(
          st.pos,
          (toWp.east / segDist) * step,
          (toWp.north / segDist) * step
        );
        desiredYaw = Math.atan2(toWp.east, -toWp.north);
        isMoving = true;
      }
    } else {
      // Turn around to face the player while waiting or celebrating!
      const toPlayer = latLngToLocalENU(st.pos, playerPos);
      if (Math.hypot(toPlayer.east, toPlayer.north) > 0.2) {
        desiredYaw = Math.atan2(toPlayer.east, -toPlayer.north);
      }
    }

    // Smooth yaw turn
    let yawDiff = Math.atan2(
      Math.sin(desiredYaw - st.yaw),
      Math.cos(desiredYaw - st.yaw)
    );
    st.yaw += yawDiff * Math.min(1, dt * 8.5);

    // Position buddy in worldGroup (pinned to ground y = 0 -> real sidewalk in WebXR!)
    const buddyEnu = latLngToLocalENU(renderOriginPos, st.pos);
    const bx = buddyEnu.east;
    const bz = -buddyEnu.north;
    this.buddy.visible = true;
    this.buddy.position.set(bx, 0, bz);

    // Gentle distance scaling so buddy stays easy to see from 5–25m away
    if (this.easterState.arBoopChonkTimer > 0) {
      this.easterState.arBoopChonkTimer = Math.max(0, this.easterState.arBoopChonkTimer - dt);
    }
    const chonkPulse =
      this.easterState.arBoopChonkTimer > 0
        ? 1 + 0.8 * Math.sin(Math.min(1, this.easterState.arBoopChonkTimer / 0.4) * (Math.PI / 2))
        : 1;
    const chonkMult = (this.easterState.megaChonk ? 1.82 : 1) * chonkPulse;
    const distScale = Math.min(1.65, Math.max(0.95, 0.95 + distToPlayer / 35)) * chonkMult;
    this.buddy.scale.setScalar(distScale);

    const {
      rig,
      spritePivot,
      spriteMesh,
      spriteFrames,
      leftLeg,
      rightLeg,
      leftArm,
      rightArm,
      head,
      torso,
      marker,
      groundRing,
    } = this.buddy.userData;

    if (st.hopTimer > 0) {
      st.hopTimer = Math.max(0, st.hopTimer - dt);
    }
    const hopLift = st.hopTimer > 0 ? Math.sin((st.hopTimer / 0.65) * Math.PI) * 0.42 : 0;

    if (spriteFrames && spritePivot.visible) {
      // Paper-Mario 2D Illustrated Sprite Mode: always face player horizontally on Y!
      const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);
      const facePlayerYaw = Math.atan2(playerLocal.east - bx, -playerLocal.north - bz);
      this.buddy.rotation.y = facePlayerYaw;

      const pick = (v, rate) =>
        Array.isArray(v) ? v[Math.floor(elapsed * rate) % v.length] : v;
      let tex = pick(spriteFrames.idle || spriteFrames.wait, 2.2);
      let flipX = 1;

      if (st.mode === 'celebrate' || st.hopTimer > 0.12) {
        tex = pick(spriteFrames.cheer, 4.8);
        const bounce = Math.abs(Math.sin(elapsed * 5.8));
        spritePivot.position.y = bounce * 0.28 + hopLift;
        spritePivot.rotation.z = Math.sin(elapsed * 6.5) * 0.1;
        spritePivot.scale.set(1 + (1 - bounce) * 0.08, 1 - (1 - bounce) * 0.06, 1);
        marker.scale.setScalar(1.3);
        groundRing.scale.setScalar(1.15 + Math.sin(elapsed * 6) * 0.15);
      } else if (isMoving) {
        // Supports both 4-frame (2 walk frames) and 8-frame (4 silky walk frames) sheets!
        st.walkCycle += dt * 10.5;
        tex = spriteFrames.walk
          ? pick(spriteFrames.walk, spriteFrames.walk.length > 2 ? 7.0 : 2.2)
          : Math.floor(elapsed * 1.9) % 2 === 0
            ? spriteFrames.walkA
            : spriteFrames.walkB;
        // Flip horizontally based on whether buddy is walking left or right across player's view
        const relMoveYaw = Math.atan2(
          Math.sin(st.yaw - facePlayerYaw),
          Math.cos(st.yaw - facePlayerYaw)
        );
        flipX = relMoveYaw < 0 ? -1 : 1;
        const bounce = Math.abs(Math.sin(st.walkCycle));
        const squish = (1 - bounce) * 0.07;
        spritePivot.position.y = bounce * 0.13 + hopLift;
        spritePivot.rotation.z = Math.sin(st.walkCycle) * 0.11;
        spritePivot.scale.set(flipX * (1 + squish), 1 - squish, 1);
        marker.scale.setScalar(0.85);
        groundRing.scale.setScalar(1);
      } else {
        // Waiting for player: front-facing waving Bibo with playful squishy rock!
        tex = pick(spriteFrames.idle || spriteFrames.wait, 2.4);
        const squish = Math.sin(elapsed * 4.2) * 0.05;
        spritePivot.position.y = Math.abs(Math.sin(elapsed * 3.8)) * 0.07 + hopLift;
        spritePivot.rotation.z = Math.sin(elapsed * 4.2) * 0.08;
        spritePivot.scale.set(1 + squish, 1 - squish, 1);
        marker.scale.setScalar(1.05 + Math.sin(elapsed * 5.5) * 0.25);
        groundRing.scale.setScalar(1 + Math.sin(elapsed * 4.5) * 0.16);
      }

      // Lively subtle hat animation (Propeller Beanie wiggles fast, Straw Hat sways, Crown bobs!)
      if (this.buddyBonkTimer > 0) {
        const BONK_DUR = 1.25;
        this.buddyBonkTimer = Math.max(0, this.buddyBonkTimer - dt);
        const u = 1 - this.buddyBonkTimer / BONK_DUR; // 0 -> 1 across the 4-frame hit sequence
        const hitFrames = spriteFrames.hit;
        if (Array.isArray(hitFrames) && hitFrames.length === 4) {
          if (u < 0.22) {
            // Stage 1: Bonk Impact (squashed shock, cap pops off!)
            tex = hitFrames[0];
            const k = 1 - u / 0.22;
            spritePivot.position.y = hopLift;
            spritePivot.rotation.z = Math.sin(elapsed * 42) * 0.12 * k;
            spritePivot.scale.set(1 + 0.16 * k, 1 - 0.16 * k, 1);
          } else if (u < 0.46) {
            // Stage 2: Stagger Recoil (stumbles backward off-balance!)
            tex = hitFrames[1];
            const k = (u - 0.22) / 0.24;
            const arc = Math.sin(k * Math.PI);
            spritePivot.position.y = arc * 0.14 + hopLift;
            spritePivot.rotation.z = -0.14 * arc;
            spritePivot.scale.set(1 - 0.05 * arc, 1 + 0.06 * arc, 1);
          } else if (u < 0.76) {
            // Stage 3: Dizzy Sway (spiral eyes + stars circling cap!)
            tex = hitFrames[2];
            const sway = Math.sin(elapsed * 13);
            spritePivot.position.y = Math.abs(sway) * 0.03 + hopLift;
            spritePivot.rotation.z = sway * 0.12;
            spritePivot.scale.set(1 + sway * 0.03, 1 - Math.abs(sway) * 0.03, 1);
          } else {
            // Stage 4: Grumpy Recovery (plants boots & shakes fist at the sky!)
            tex = hitFrames[3];
            const k = (u - 0.76) / 0.24;
            const shake = Math.abs(Math.sin(k * Math.PI * 2));
            spritePivot.position.y = shake * 0.06 + hopLift;
            spritePivot.rotation.z = Math.sin(elapsed * 22) * 0.05;
            spritePivot.scale.set(1 + shake * 0.04, 1 - shake * 0.03, 1);
          }
        } else {
          const t = this.buddyBonkTimer / BONK_DUR;
          spritePivot.rotation.z = Math.sin(elapsed * 34) * 0.3 * t;
          spritePivot.scale.set(flipX * (1 + 0.14 * t), 1 - 0.14 * t, 1);
        }
      }

      const hat = this.buddy.userData.hatOverlay;
      if (hat && hat.visible) {
        const baseY = this._equippedHatId === 'hat-kitsune' ? 1.54 : 1.64;
        const speed = this._equippedHatId === 'hat-beanie' ? 14 : 4.5;
        hat.position.y = baseY + Math.sin(elapsed * 5.5) * 0.025;
        hat.rotation.z = Math.sin(elapsed * speed) * (this._equippedHatId === 'hat-beanie' ? 0.1 : 0.06);
      }

      if (spriteMesh.material.map !== tex) {
        spriteMesh.material.map = tex;
        spriteMesh.material.needsUpdate = true;
      }

      marker.position.y = 2.02 + Math.sin(elapsed * 3.8) * 0.1 + hopLift;
      marker.rotation.y = elapsed * 2.6;
      return;
    }

    // Fallback 3D articulated animation before sprite sheets finish loading
    this.buddy.rotation.y = st.yaw;

    if (isMoving) {
      // Cute chubby penguin-style waddle + bouncy squish!
      st.walkCycle += dt * 11.2;
      const swing = Math.sin(st.walkCycle) * 0.62;
      const bounce = Math.abs(Math.sin(st.walkCycle));
      leftLeg.rotation.x = swing;
      rightLeg.rotation.x = -swing;
      leftArm.rotation.x = -swing * 0.7;
      rightArm.rotation.x = swing * 0.7;
      leftArm.rotation.z = -0.36;
      rightArm.rotation.z = 0.36;
      rig.position.y = bounce * 0.1 + hopLift;
      rig.rotation.z = Math.sin(st.walkCycle) * 0.14;
      rig.scale.set(1 + (1 - bounce) * 0.06, 1 - (1 - bounce) * 0.05, 1 + (1 - bounce) * 0.06);
      torso.rotation.z = Math.sin(st.walkCycle) * 0.05;
      head.rotation.y = Math.sin(st.walkCycle * 0.5) * 0.1;
      head.rotation.x = -0.04;
      marker.scale.setScalar(0.85);
      groundRing.scale.setScalar(1);
    } else if (st.mode === 'wait') {
      // Plump squishy idle bounce + enthusiastic stubby arm wave!
      const squish = Math.sin(elapsed * 4.2) * 0.045;
      leftLeg.rotation.x *= 0.82;
      rightLeg.rotation.x *= 0.82;
      leftArm.rotation.x *= 0.82;
      leftArm.rotation.z = -0.34;
      rightArm.rotation.x = -0.22;
      rightArm.rotation.z = 2.3 + Math.sin(elapsed * 8.5) * 0.45;
      rig.position.y = Math.abs(Math.sin(elapsed * 3.8)) * 0.08 + hopLift;
      rig.rotation.z = Math.sin(elapsed * 3.8) * 0.06;
      rig.scale.set(1 + squish, 1 - squish, 1 + squish);
      torso.rotation.z = 0;
      head.rotation.y = Math.sin(elapsed * 2.4) * 0.16;
      head.rotation.x = 0.06;
      const pulse = 1.05 + Math.sin(elapsed * 5.5) * 0.25;
      marker.scale.setScalar(pulse);
      groundRing.scale.setScalar(1 + Math.sin(elapsed * 4.5) * 0.16);
    } else {
      // Celebrate mode: joyful chubby jump & double-arm wave!
      const bounce = Math.abs(Math.sin(elapsed * 5.5));
      leftLeg.rotation.x = 0;
      rightLeg.rotation.x = 0;
      leftArm.rotation.x = 0;
      rightArm.rotation.x = 0;
      leftArm.rotation.z = -2.45 - Math.sin(elapsed * 9.5) * 0.28;
      rightArm.rotation.z = 2.45 + Math.sin(elapsed * 9.5) * 0.28;
      rig.position.y = bounce * 0.3 + hopLift;
      rig.rotation.z = Math.sin(elapsed * 5.5) * 0.08;
      rig.scale.set(1 + (1 - bounce) * 0.08, 1 - (1 - bounce) * 0.06, 1 + (1 - bounce) * 0.08);
      torso.rotation.z = 0;
      head.rotation.y = Math.sin(elapsed * 3.5) * 0.2;
      marker.scale.setScalar(1.3);
      groundRing.scale.setScalar(1.15 + Math.sin(elapsed * 6) * 0.15);
    }

    marker.position.y = 2.02 + Math.sin(elapsed * 3.8) * 0.1 + hopLift;
    marker.rotation.y = elapsed * 2.6;
  }

  /**
   * Spawn hand-inked comic star bursts + a floating "+1" sticker when collecting an orb!
   */
  spawnCollectionBurst(east, north) {
    // 1. Floating "+1" comic badge rising straight up
    const plusMat = new THREE.MeshBasicMaterial({
      map: this.propTex.burstPlusOne,
      transparent: true,
      opacity: 1,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const plusMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 1.1), plusMat);
    plusMesh.position.set(east, 1.7, -north);
    this.particleGroup.add(plusMesh);
    this.particles.push({
      mesh: plusMesh,
      vx: 0,
      vy: 2.0,
      vz: 0,
      gravity: 0.8,
      spin: 0,
      isBillboard: true,
      life: 0,
      maxLife: 1.25,
    });

    // 2. Burst of 16 hand-inked spinning comic stars
    const count = 16;
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: i % 2 === 0 ? this.propTex.burstStarGold : this.propTex.burstStarBlaze,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const size = 0.34 + Math.random() * 0.24;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
      mesh.position.set(east, 1.35, -north);
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.35;
      const speed = 1.6 + Math.random() * 3.8;
      this.particleGroup.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(angle) * speed,
        vy: 2.3 + Math.random() * 3.6,
        vz: Math.sin(angle) * speed,
        gravity: 7.2,
        spin: (Math.random() - 0.5) * 9,
        isBillboard: true,
        life: 0,
        maxLife: 0.9 + Math.random() * 0.4,
      });
    }
  }

  /**
   * Render one frame synced to player position, heading, pitch, trail breadcrumbs, and obstacles.
   * Supports both standard camera+optical-flow mode and WebXR 6DoF ground-locked mode.
   */
  render({
    playerPos,
    headingDeg,
    hasCompass = false,
    gpsFixAt = 0,
    pitchDeg,
    rollDeg = 0,
    cameraQuat = null,
    vioState = null,
    onVioReanchor = null,
    waypoints,
    activeIndex,
    obstacles,
    cameraFeedActive,
    obstacleNudgeDeg = 0,
    obstacleStatus = 'clear',
    duoPartner = null,
    duoMode = null,
    goldenBeacon = null,
    squadFollowers = [],
    checkinPose = false,
    hideArDuringAlign = false,
    xrFrame = null,
  }) {
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const elapsed = this.clock.elapsedTime;

    // Smoothly interpolate YOLO obstacle steering angle so the 3D arrow glides
    this.smoothNudgeDeg += (obstacleNudgeDeg - this.smoothNudgeDeg) * Math.min(1, dt * 8);

    const isXR = Boolean(this.xrSession && xrFrame);
    let renderOriginPos = playerPos;
    let effectiveHeadingDeg = headingDeg;
    let xrCamPos = null;
    let xrFwd = null;

    if (isXR) {
      const refSpace = this.renderer.xr.getReferenceSpace() || this.xrRefSpace;
      if (refSpace) this.xrRefSpace = refSpace;

      const viewerPose = refSpace && typeof xrFrame.getViewerPose === 'function'
        ? xrFrame.getViewerPose(refSpace)
        : null;
      if (viewerPose && viewerPose.transform) {
        this._xrTmpPos.copy(viewerPose.transform.position);
        this._xrTmpQuat.copy(viewerPose.transform.orientation);
        xrCamPos = this._xrTmpPos;
      } else {
        const xrCam = this.renderer.xr.getCamera(this.camera);
        xrCam.matrixWorld.decompose(this._xrTmpPos, this._xrTmpQuat, this._xrTmpScale);
        xrCamPos = this._xrTmpPos;
      }

      // Horizontal forward direction in XR world space
      xrFwd = this._xrTmpFwd.set(0, 0, -1).applyQuaternion(this._xrTmpQuat);
      this.xrLastPitchDeg = Math.asin(Math.max(-1, Math.min(1, xrFwd.y))) / DEG2RAD;
      xrFwd.y = 0;
      if (xrFwd.lengthSq() > 1e-5) {
        xrFwd.normalize();
      } else {
        xrFwd.set(0, 0, -1);
      }
      const xrYawRad = Math.atan2(xrFwd.x, -xrFwd.z);

      // Lock ENU North to ARCore 6DoF world ONCE (never continuously rotate worldGroup from noisy compass!)
      const targetNorthOffset = headingDeg * DEG2RAD - xrYawRad;
      if (this.xrNorthOffsetRad === null) {
        this.xrNorthOffsetRad = targetNorthOffset;
        this._xrNorthLockedWithCompass = Boolean(hasCompass);
      } else if (!this._xrNorthLockedWithCompass && hasCompass) {
        // Snap once when real compass finishes booting after frame 0, then stay 100% ARCore-locked!
        this.xrNorthOffsetRad = targetNorthOffset;
        this._xrNorthLockedWithCompass = true;
      }

      effectiveHeadingDeg = (((xrYawRad + this.xrNorthOffsetRad) / DEG2RAD) % 360 + 360) % 360;
      this.xrLastEffectiveHeading = effectiveHeadingDeg;

      // Anchor worldGroup in ARCore 6DoF space before updating hardware XRAnchor pose!
      if (!this.xrAnchorPos || !this.xrAnchorGps) {
        this.xrAnchorPos = new THREE.Vector3(xrCamPos.x, 0, xrCamPos.z);
        this.xrAnchorGps = playerPos ? { lat: playerPos.lat, lng: playerPos.lng } : null;
      }

      // Ground-plane hit-testing + native hardware XRAnchor floor pinning!
      this._updateXRGroundLock(xrFrame, xrCamPos, dt);

      if (playerPos && this.xrAnchorPos && this.xrAnchorGps) {
        // Compute current player GPS from rock-solid ARCore 6DoF walking displacement
        const dx = xrCamPos.x - this.xrAnchorPos.x;
        const dz = xrCamPos.z - this.xrAnchorPos.z;
        const cosN = Math.cos(this.xrNorthOffsetRad);
        const sinN = Math.sin(this.xrNorthOffsetRad);
        const localEast = dx * cosN - dz * sinN;
        const localNorth = -(dx * sinN + dz * cosN);
        this.xrLastEffectivePos = offsetLatLng(this.xrAnchorGps, localEast, localNorth);

        // Only re-anchor ONCE per brand-new GPS fix (never reapply stale GPS across frames!)
        const isFreshFix = gpsFixAt > 0 && gpsFixAt !== this._lastAppliedGpsFixAt;
        if (isFreshFix) {
          const acc = Number.isFinite(playerPos.accuracy) ? playerPos.accuracy : 99;
          const driftM = haversineDistance(this.xrLastEffectivePos, playerPos);
          this._lastAppliedGpsFixAt = gpsFixAt;
          if (driftM > 250) {
            this.xrAnchorGps = { lat: playerPos.lat, lng: playerPos.lng };
            const prevX = this.xrAnchorPos.x;
            const prevZ = this.xrAnchorPos.z;
            this.xrAnchorPos.set(xrCamPos.x, 0, xrCamPos.z);
            this._xrAnchorOffsetX += this.xrAnchorPos.x - prevX;
            this._xrAnchorOffsetZ += this.xrAnchorPos.z - prevZ;
          } else if (acc <= 18 && driftM > 12) {
            this.xrAnchorGps = {
              lat: this.xrLastEffectivePos.lat + (playerPos.lat - this.xrLastEffectivePos.lat) * 0.25,
              lng: this.xrLastEffectivePos.lng + (playerPos.lng - this.xrLastEffectivePos.lng) * 0.25,
            };
            const prevX = this.xrAnchorPos.x;
            const prevZ = this.xrAnchorPos.z;
            this.xrAnchorPos.set(xrCamPos.x, 0, xrCamPos.z);
            this._xrAnchorOffsetX += this.xrAnchorPos.x - prevX;
            this._xrAnchorOffsetZ += this.xrAnchorPos.z - prevZ;
          }
        }
      }

      this.worldGroup.position.set(
        this.xrAnchorPos ? this.xrAnchorPos.x : xrCamPos.x,
        this.xrGroundY,
        this.xrAnchorPos ? this.xrAnchorPos.z : xrCamPos.z
      );
      this.worldGroup.rotation.set(0, this.xrNorthOffsetRad, 0);
      renderOriginPos = this.xrAnchorGps || playerPos;
      this.trackingMode = this.xrFloorAnchor ? 'xr-anchor' : 'xr-6dof';
      this.simBackdrop.visible = false;
    } else {
      // Standard Camera Mode (iOS Safari, non-ARCore Android, or YOLO mode):
      // Full 3D gyro quaternion + Ground-Plane Visual-Inertial Odometry (VIO 6DoF translation!)
      this.worldGroup.position.set(0, 0, 0);
      this.worldGroup.rotation.set(0, 0, 0);

      const useVio = Boolean(vioState && cameraFeedActive && playerPos);
      if (useVio) {
        if (!this.camAnchorGps) {
          this.camAnchorGps = { lat: playerPos.lat, lng: playerPos.lng };
        }
        const vioEast = vioState.east || 0;
        const vioNorth = vioState.north || 0;
        this.camLastEffectivePos = offsetLatLng(this.camAnchorGps, vioEast, vioNorth);

        // Only re-anchor ONCE per brand-new GPS fix (never reapply stale GPS across frames!)
        const isFreshFix = gpsFixAt > 0 && gpsFixAt !== this._lastAppliedGpsFixAt;
        if (isFreshFix) {
          const acc = Number.isFinite(playerPos.accuracy) ? playerPos.accuracy : 99;
          const driftM = haversineDistance(this.camLastEffectivePos, playerPos);
          const reanchorDist = vioState.locked ? 12 : 4.5;
          this._lastAppliedGpsFixAt = gpsFixAt;
          if (driftM > 250) {
            this.camAnchorGps = { lat: playerPos.lat, lng: playerPos.lng };
            this.camLastEffectivePos = { ...this.camAnchorGps };
            if (typeof onVioReanchor === 'function') onVioReanchor();
            this.camera.position.set(0, EYE_HEIGHT, 0);
          } else if (acc <= 25 && driftM > reanchorDist) {
            this.camAnchorGps = {
              lat: this.camLastEffectivePos.lat + (playerPos.lat - this.camLastEffectivePos.lat) * 0.35,
              lng: this.camLastEffectivePos.lng + (playerPos.lng - this.camLastEffectivePos.lng) * 0.35,
            };
            this.camLastEffectivePos = { ...this.camAnchorGps };
            if (typeof onVioReanchor === 'function') onVioReanchor();
            this.camera.position.set(0, EYE_HEIGHT, 0);
          } else {
            this.camera.position.set(vioEast, EYE_HEIGHT, -vioNorth);
          }
        } else {
          this.camera.position.set(vioEast, EYE_HEIGHT, -vioNorth);
        }
        renderOriginPos = this.camAnchorGps;
        this.trackingMode = vioState.locked ? 'vio-6dof' : 'cam-3dof';
      } else {
        this.camAnchorGps = null;
        this.camLastEffectivePos = null;
        this.camera.position.set(0, EYE_HEIGHT, 0);
        this.trackingMode = 'cam-3dof';
      }

      if (cameraQuat) {
        this.camera.quaternion.set(cameraQuat.x, cameraQuat.y, cameraQuat.z, cameraQuat.w);
      } else {
        this.camera.rotation.set(
          pitchDeg * DEG2RAD,
          -headingDeg * DEG2RAD,
          rollDeg * DEG2RAD,
          'YXZ'
        );
      }
      this.xrReticle.visible = false;

      // Show subtle 3D grid only when live camera video is not running
      this.simBackdrop.visible = !cameraFeedActive;
      if (this.simBackdrop.visible && playerPos) {
        const ref = { lat: Math.floor(playerPos.lat * 100) / 100, lng: Math.floor(playerPos.lng * 100) / 100 };
        const enu = latLngToLocalENU(ref, playerPos);
        this.simBackdrop.position.set(
          -(enu.east % 4),
          0,
          enu.north % 4
        );
      }
    }

    // Update active hand-inked orbs, pavement arrows, Paper-Bibo buddies, guide dart, signs, and comic bursts
    const activePlayerPos = isXR
      ? this.xrLastEffectivePos || playerPos
      : this.camLastEffectivePos || playerPos;
    const activeWaypoints = hideArDuringAlign ? [] : waypoints;
    this._updateWaypoints(activePlayerPos, renderOriginPos, activeWaypoints, activeIndex, elapsed);
    this._updateTrailChevrons(renderOriginPos, activeWaypoints, activeIndex, elapsed);
    const meetupPartner = duoPartner || this.duoMeetup.partnerSnapshot;
    if (hideArDuringAlign) {
      this.buddy.visible = false;
      this.buddyState.pos = null;
      this._updatePartnerBuddy(null, null, null, null, [], dt, elapsed);
    } else if (checkinPose) {
      this._updateCheckinPoseBuddy(effectiveHeadingDeg, elapsed, isXR);
      this._updatePartnerBuddy(null, null, null, null, [], dt, elapsed);
    } else if (this.duoMeetup.active && meetupPartner) {
      this._updateDuoMeetupAnimation(
        activePlayerPos,
        renderOriginPos,
        meetupPartner,
        dt,
        elapsed
      );
    } else {
      if (this.duoMeetup.active) this.clearDuoMeetup();
      this._updateTrailBuddy(
        activePlayerPos,
        renderOriginPos,
        waypoints,
        activeIndex,
        dt,
        elapsed
      );
      this._updatePartnerBuddy(
        activePlayerPos,
        renderOriginPos,
        duoPartner,
        goldenBeacon,
        waypoints,
        dt,
        elapsed
      );
    }
    this._updateSquadFollowers(activePlayerPos, renderOriginPos, squadFollowers, dt, elapsed);
    this._updatePetBuddy(activePlayerPos, renderOriginPos, dt, elapsed);
    this._updateGuideArrow(
      activePlayerPos,
      effectiveHeadingDeg,
      hideArDuringAlign || checkinPose ? [] : activeWaypoints,
      activeIndex,
      elapsed,
      obstacleStatus,
      isXR ? { xrCamPos, xrFwd } : null
    );
    this._updateObstacles(activePlayerPos, renderOriginPos, obstacles, elapsed);
    this._updateSkyCreatures(dt, elapsed, effectiveHeadingDeg, hideArDuringAlign || checkinPose);
    this._updateShotProjectiles(dt);
    this._updateParticles(dt, activePlayerPos, renderOriginPos);

    this.renderer.render(this.scene, this.camera);

    if (isXR && this._pendingSnapRequest) {
      const req = this._pendingSnapRequest;
      try {
        const cameraCanvas = this._captureXRCameraCanvas(xrFrame);
        // Retry up to 3 XR frames if camera-access texture isn't populated on the first frame
        if (!cameraCanvas && req.attempts < 3) {
          req.attempts += 1;
        } else {
          this._pendingSnapRequest = null;
          const xrCam = this.renderer.xr.getCamera(this.camera);
          const srcCam = xrCam && xrCam.cameras && xrCam.cameras[0] ? xrCam.cameras[0] : xrCam;
          const arCanvas = this._captureSceneToCanvas(req.outW, req.outH, srcCam, {
            transparent: Boolean(cameraCanvas),
          });
          req.resolve({ cameraCanvas, arCanvas });
        }
      } catch (err) {
        this._pendingSnapRequest = null;
        console.warn('[ARRenderer] XR snapshot capture failed:', err);
        req.resolve({ cameraCanvas: null, arCanvas: null });
      }
    }
  }

  _updateXRGroundLock(xrFrame, xrCamPos, dt) {
    const refSpace = this.renderer.xr.getReferenceSpace() || this.xrRefSpace;
    if (!refSpace) {
      this.xrReticle.visible = false;
      return;
    }
    this.xrRefSpace = refSpace;

    // 1) If ARCore already created a hardware XRAnchor on the floor, track its exact world-locked pose!
    if (this.xrFloorAnchor) {
      const anchorPose = xrFrame.getPose(this.xrFloorAnchor.anchorSpace, refSpace);
      if (anchorPose && anchorPose.transform) {
        const p = anchorPose.transform.position;
        this.xrGroundY = p.y;
        if (this.xrAnchorPos) {
          this.xrAnchorPos.set(p.x + this._xrAnchorOffsetX, 0, p.z + this._xrAnchorOffsetZ);
        }
        this.xrGroundLocked = true;
        this._xrGroundLockTimer = Math.min(3, this._xrGroundLockTimer + dt);
        this.xrReticle.visible = false;
        return;
      }
    }

    if (!this.xrHitTestSource) {
      this.xrReticle.visible = false;
      return;
    }

    const hits = xrFrame.getHitTestResults(this.xrHitTestSource);
    let foundGround = false;

    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      const pose = hit.getPose(refSpace);
      if (!pose) continue;

      this._xrTmpHitMat.fromArray(pose.transform.matrix);
      this._xrTmpHitPos.setFromMatrixPosition(this._xrTmpHitMat);
      // Extract surface normal (Y-axis column of hit transform)
      this._xrTmpHitUp.setFromMatrixColumn(this._xrTmpHitMat, 1).normalize();

      // Accept horizontal ground-like planes below eye level; pin hardware XRAnchor on first solid floor hit!
      if (this._xrTmpHitUp.y > 0.78 && this._xrTmpHitPos.y < xrCamPos.y - 0.45) {
        if (!this.xrGroundLocked || this._xrGroundLockTimer < 1.2) {
          const smooth = this.xrGroundLocked ? 0.15 : 0.65;
          this.xrGroundY += (this._xrTmpHitPos.y - this.xrGroundY) * smooth;
        }
        this.xrGroundLocked = true;
        this._xrGroundLockTimer = Math.min(3, this._xrGroundLockTimer + dt);
        foundGround = true;

        // Upgrade to native ARCore XRAnchor so physical floor position stays locked even across loop closures!
        if (!this.xrFloorAnchor && !this._xrCreatingAnchor && typeof hit.createAnchor === 'function') {
          this._xrCreatingAnchor = true;
          const hitX = this._xrTmpHitPos.x;
          const hitZ = this._xrTmpHitPos.z;
          const snapAnchorX = this.xrAnchorPos ? this.xrAnchorPos.x : xrCamPos.x;
          const snapAnchorZ = this.xrAnchorPos ? this.xrAnchorPos.z : xrCamPos.z;
          const sessionAtCreate = this.xrSession;
          hit
            .createAnchor()
            .then((anchor) => {
              if (this.xrSession !== sessionAtCreate) {
                try {
                  anchor.delete();
                } catch {
                  // ignore
                }
                return;
              }
              this.xrFloorAnchor = anchor;
              this._xrAnchorOffsetX = snapAnchorX - hitX;
              this._xrAnchorOffsetZ = snapAnchorZ - hitZ;
              this._xrCreatingAnchor = false;
            })
            .catch(() => {
              this._xrCreatingAnchor = false;
            });
        }

        // Briefly pulse ground-lock ring when first locking, then fade out to keep game view clean
        if (this._xrGroundLockTimer < 1.8) {
          this.xrReticle.visible = true;
          this.xrReticle.position.copy(this._xrTmpHitPos);
          this.xrReticle.position.y += 0.015;
          this.xrReticle.material.opacity = Math.max(0, 0.75 * (1 - this._xrGroundLockTimer / 1.8));
        } else {
          this.xrReticle.visible = false;
        }
        break;
      }
    }

    if (!foundGround && !this.xrGroundLocked) {
      // Only fall back to eye-height estimate when using 'local' without 'local-floor'
      if (!this._xrUsingLocalFloor) {
        this.xrGroundY += (xrCamPos.y - EYE_HEIGHT - this.xrGroundY) * 0.08;
      }
      this.xrReticle.visible = false;
    }
  }

  _updateWaypoints(playerPos, renderOriginPos, waypoints, activeIndex, elapsed) {
    const hasTrail =
      playerPos && renderOriginPos && waypoints && waypoints.length > 0 && activeIndex < waypoints.length;
    if (!hasTrail) {
      this.waypointMeshes.forEach((m) => (m.visible = false));
      this.destinationBeacon.visible = false;
      return;
    }

    const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);
    const px = playerLocal.east;
    const pz = -playerLocal.north;

    // Render up to 7 upcoming hand-inked 2.5D diamond orbs
    const lastIdx = waypoints.length - 1;
    const maxVisible = Math.min(lastIdx, activeIndex + 7);
    let poolIdx = 0;

    for (let i = activeIndex; i < maxVisible; i++) {
      const wp = waypoints[i];
      const enu = latLngToLocalENU(renderOriginPos, wp);
      const wx = enu.east;
      const wz = -enu.north;
      const dist = Math.hypot(wx - px, wz - pz);
      if (dist > 350) continue;

      let holder = this.waypointMeshes[poolIdx];
      if (!holder) {
        holder = this._createWaypointObject();
        this.waypointGroup.add(holder);
        this.waypointMeshes.push(holder);
      }

      const isNext = i === activeIndex;
      const isMilestone = Boolean(wp.isMilestone);
      holder.visible = true;
      holder.position.set(wx, 0, wz);

      const distScale = Math.min(2.4, 1 + dist / 95) * (isNext ? 1.15 : isMilestone ? 1.18 : 0.92);
      holder.scale.setScalar(distScale);

      const orb = holder.userData.orb;
      const ring = holder.userData.ring;

      // Billboard 2D inked diamond directly toward player + playful cartoon rock & bob!
      orb.position.y = 1.48 + Math.sin(elapsed * 3.2 + i * 0.9) * 0.22;
      orb.rotation.y = Math.atan2(px - wx, pz - wz);
      orb.rotation.z = Math.sin(elapsed * 2.8 + i) * 0.1;

      const orbTex = isNext
        ? this.propTex.orbNext
        : isMilestone
          ? this.propTex.orbMilestone
          : this.propTex.orbUpcoming;
      if (orb.material.map !== orbTex) {
        orb.material.map = orbTex;
        orb.material.needsUpdate = true;
      }

      const ringTex = isNext
        ? this.propTex.groundRingNext
        : isMilestone
          ? this.propTex.groundRingGold
          : this.propTex.groundRingCobalt;
      if (ring.material.map !== ringTex) {
        ring.material.map = ringTex;
        ring.material.needsUpdate = true;
      }
      ring.material.opacity = isNext ? 0.95 : 0.6;
      ring.rotation.y = elapsed * (isNext ? 0.9 : 0.4);
      const pulse = isNext ? 1 + Math.sin(elapsed * 4.5) * 0.14 : 1;
      ring.scale.setScalar(pulse);

      poolIdx++;
    }

    for (let k = poolIdx; k < this.waypointMeshes.length; k++) {
      this.waypointMeshes[k].visible = false;
    }

    // Place the Destination Beacon at the final waypoint with billboarded 2D Summit Trophy
    const dest = waypoints[lastIdx];
    const destEnu = latLngToLocalENU(renderOriginPos, dest);
    const destDist = Math.hypot(destEnu.east, destEnu.north);
    const renderScale = destDist > 220 ? 220 / destDist : 1;
    const dx = destEnu.east * renderScale;
    const dz = -destEnu.north * renderScale;

    this.destinationBeacon.visible = true;
    this.destinationBeacon.position.set(dx, 0, dz);
    const beaconScale = Math.min(2.4, 1 + Math.min(destDist, 220) / 110);
    this.destinationBeacon.scale.set(beaconScale, 1, beaconScale);

    const crown = this.destinationBeacon.userData.crown;
    crown.rotation.y = Math.atan2(px - dx, pz - dz);
    crown.rotation.z = Math.sin(elapsed * 2.6) * 0.08;
    crown.position.y = 3.2 + Math.sin(elapsed * 2.6) * 0.32;

    const rPulse = 1 + Math.sin(elapsed * 3.8) * 0.16;
    this.destinationBeacon.userData.ring.scale.setScalar(rPulse);
    this.destinationBeacon.userData.ring.rotation.y = -elapsed * 0.5;
  }

  _createWaypointObject() {
    const group = new THREE.Group();
    const orb = new THREE.Mesh(
      this.orbPlaneGeo,
      new THREE.MeshBasicMaterial({
        map: this.propTex.orbNext,
        transparent: true,
        alphaTest: 0.08,
        side: THREE.DoubleSide,
      })
    );
    orb.position.y = 1.48;
    group.add(orb);

    const ring = new THREE.Mesh(
      this.ringPlaneGeo,
      new THREE.MeshBasicMaterial({
        map: this.propTex.groundRingNext,
        transparent: true,
        alphaTest: 0.06,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    ring.position.y = 0.05;
    group.add(ring);

    group.userData = { orb, ring };
    return group;
  }

  /**
   * Place animated glowing chevrons along the ground from the player -> next 3 waypoints.
   */
  _updateTrailChevrons(playerPos, waypoints, activeIndex, elapsed) {
    const hasTrail = playerPos && waypoints && waypoints.length > 0 && activeIndex < waypoints.length;
    if (!hasTrail) {
      this.chevronMeshes.forEach((m) => (m.visible = false));
      return;
    }

    // Build path segments starting at player (0, 0) through next 3 waypoints
    const pts = [{ x: 0, z: 0 }];
    const endIdx = Math.min(waypoints.length - 1, activeIndex + 3);
    for (let i = activeIndex; i <= endIdx; i++) {
      const enu = latLngToLocalENU(playerPos, waypoints[i]);
      pts.push({ x: enu.east, z: -enu.north });
    }

    let poolIdx = 0;
    const spacing = 3.2; // meters between ground chevrons
    const maxChevrons = 36;
    const flowPhase = (elapsed * 2.8) % 1; // Animated ripple traveling forward!

    for (let s = 0; s < pts.length - 1 && poolIdx < maxChevrons; s++) {
      const a = pts[s];
      const b = pts[s + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const segLen = Math.hypot(dx, dz);
      if (segLen < 1.5) continue;

      const yaw = Math.atan2(-dx, -dz); // Align -Z chevron tip toward (dx, dz)
      const startDist = s === 0 ? 2.4 : 0.8;

      for (let d = startDist + flowPhase * spacing; d < segLen - 0.8 && poolIdx < maxChevrons; d += spacing) {
        const t = d / segLen;
        const x = a.x + dx * t;
        const z = a.z + dz * t;
        const distFromPlayer = Math.hypot(x, z);
        if (distFromPlayer > 95) break;

        let mesh = this.chevronMeshes[poolIdx];
        if (!mesh) {
          const mat = new THREE.MeshBasicMaterial({
            map: this.propTex.groundArrowNext,
            transparent: true,
            alphaTest: 0.06,
            opacity: 0.9,
            side: THREE.DoubleSide,
            depthWrite: false,
          });
          mesh = new THREE.Mesh(this.chevronGeo, mat);
          this.chevronGroup.add(mesh);
          this.chevronMeshes.push(mesh);
        }

        mesh.visible = true;
        mesh.position.set(x, 0.08, z);
        mesh.rotation.y = yaw;

        // Wave brightness & inked arrow color traveling forward along the pavement
        const wave = 0.65 + 0.35 * Math.sin(elapsed * 5.0 - poolIdx * 0.65);
        const fade = Math.max(0.15, 1 - distFromPlayer / 95);
        mesh.material.opacity = wave * fade;
        const desiredTex = s === 0 ? this.propTex.groundArrowNext : this.propTex.groundArrowFar;
        if (mesh.material.map !== desiredTex) {
          mesh.material.map = desiredTex;
          mesh.material.needsUpdate = true;
        }

        poolIdx++;
      }
    }

    for (let k = poolIdx; k < this.chevronMeshes.length; k++) {
      this.chevronMeshes[k].visible = false;
    }
  }

  /**
   * Floating 3D guide arrow hovering slightly below eye level ahead of the camera,
   * always pointing directly toward the active waypoint.
   */
  _updateGuideArrow(playerPos, headingDeg, waypoints, activeIndex, elapsed, obstacleStatus = 'clear', xrCtx = null) {
    if (!playerPos || !waypoints || activeIndex >= waypoints.length) {
      this.arrowMesh.visible = false;
      return;
    }

    const target = waypoints[activeIndex];
    const enu = latLngToLocalENU(playerPos, target);
    const bob = Math.sin(elapsed * 3.2) * 0.06;

    this.arrowMesh.visible = true;
    const targetYaw = Math.atan2(-enu.east, enu.north) - this.smoothNudgeDeg * DEG2RAD;

    if (xrCtx && xrCtx.xrCamPos && xrCtx.xrFwd) {
      this.arrowMesh.position.set(
        xrCtx.xrCamPos.x + xrCtx.xrFwd.x * 2.8,
        xrCtx.xrCamPos.y - 0.45 + bob,
        xrCtx.xrCamPos.z + xrCtx.xrFwd.z * 2.8
      );
      this.arrowMesh.rotation.set(0, targetYaw + (this.xrNorthOffsetRad || 0), 0);
    } else {
      const hRad = headingDeg * DEG2RAD;
      const fwdX = Math.sin(hRad);
      const fwdZ = -Math.cos(hRad);
      this.arrowMesh.position.set(
        fwdX * 3.1,
        EYE_HEIGHT - 0.52 + bob,
        fwdZ * 3.1
      );
      this.arrowMesh.rotation.set(0, targetYaw, 0);
    }

    const mat = this.arrowMesh.userData.material;
    if (mat) {
      const dartTex =
        obstacleStatus === 'stop'
          ? this.propTex.guideDartStop
          : obstacleStatus === 'steer-left' || obstacleStatus === 'steer-right'
            ? this.propTex.guideDartSteer
            : this.propTex.guideDartNormal;
      if (mat.map !== dartTex) {
        mat.map = dartTex;
        mat.needsUpdate = true;
      }
    }
  }

  /**
   * Render hand-inked cartoon warning signs where the player tapped "Detour".
   */
  _updateObstacles(playerPos, renderOriginPos, obstacles, elapsed) {
    if (!playerPos || !renderOriginPos || !obstacles || obstacles.length === 0) {
      this.obstacleMeshes.forEach((m) => (m.visible = false));
      return;
    }

    const playerLocal = latLngToLocalENU(renderOriginPos, playerPos);
    const px = playerLocal.east;
    const pz = -playerLocal.north;

    obstacles.forEach((obs, i) => {
      const enu = latLngToLocalENU(renderOriginPos, obs);
      const ox = enu.east;
      const oz = -enu.north;
      let group = this.obstacleMeshes[i];
      if (!group) {
        group = new THREE.Group();
        const sign = new THREE.Mesh(
          new THREE.PlaneGeometry(1.5, 1.5),
          new THREE.MeshBasicMaterial({
            map: this.propTex.hazardSign,
            transparent: true,
            alphaTest: 0.08,
            side: THREE.DoubleSide,
          })
        );
        sign.position.y = 0.75;

        const ring = new THREE.Mesh(
          this.ringPlaneGeo,
          new THREE.MeshBasicMaterial({
            map: this.propTex.groundRingDanger,
            transparent: true,
            alphaTest: 0.06,
            side: THREE.DoubleSide,
            depthWrite: false,
          })
        );
        ring.position.y = 0.06;
        group.add(sign, ring);
        group.userData = { sign, ring };
        this.obstacleGroup.add(group);
        this.obstacleMeshes.push(group);
      }

      group.visible = true;
      group.position.set(ox, 0, oz);
      group.userData.sign.rotation.y = Math.atan2(px - ox, pz - oz);
      group.userData.sign.rotation.z = Math.sin(elapsed * 5 + i) * 0.06;
      const pulse = 1 + Math.sin(elapsed * 6 + i) * 0.16;
      group.userData.ring.scale.setScalar(pulse);
    });

    for (let k = obstacles.length; k < this.obstacleMeshes.length; k++) {
      this.obstacleMeshes[k].visible = false;
    }
  }

  _updateParticles(dt, playerPos, renderOriginPos) {
    const playerLocal =
      playerPos && renderOriginPos
        ? latLngToLocalENU(renderOriginPos, playerPos)
        : { east: 0, north: 0 };
    const px = playerLocal.east;
    const pz = -playerLocal.north;

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += dt;
      if (p.life >= p.maxLife) {
        this.particleGroup.remove(p.mesh);
        p.mesh.geometry.dispose();
        p.mesh.material.dispose();
        this.particles.splice(i, 1);
        continue;
      }
      p.vy -= (p.gravity ?? 7.2) * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y = Math.max(0.08, p.mesh.position.y + p.vy * dt);
      p.mesh.position.z += p.vz * dt;
      if (p.isBillboard) {
        p.mesh.rotation.y = Math.atan2(px - p.mesh.position.x, pz - p.mesh.position.z);
        p.mesh.rotation.z += (p.spin || 0) * dt;
      }
      p.mesh.material.opacity = Math.max(0, 1 - p.life / p.maxLife);
    }
  }

  renderNow() {
    if (this.xrSession) return;
    try {
      this.renderer.render(this.scene, this.camera);
    } catch {
      // Ignore if context is unavailable
    }
  }

  /**
   * Captures the live 3D AR overlay (and live ARCore camera pixels when in WebXR)
   * reliably on both WebXR Android Chrome and standard Camera+Canvas browsers.
   */
  captureFrameLayers(outW, outH) {
    if (this.xrSession) {
      return new Promise((resolve) => {
        let done = false;
        const finish = (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(res);
        };
        const timer = setTimeout(() => {
          if (this._pendingSnapRequest && this._pendingSnapRequest.resolve === finish) {
            this._pendingSnapRequest = null;
          }
          finish({ cameraCanvas: null, arCanvas: null });
        }, 1200);
        this._pendingSnapRequest = { outW, outH, attempts: 0, resolve: finish };
      });
    }

    const arCanvas = this._captureSceneToCanvas(outW, outH, this.camera, { transparent: true });
    return Promise.resolve({ cameraCanvas: null, arCanvas });
  }

  _rgbaFlipYToCanvas(pixels, width, height) {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    const img = ctx.createImageData(width, height);
    const dst = img.data;
    const rowBytes = width * 4;
    for (let y = 0; y < height; y++) {
      const srcOff = (height - 1 - y) * rowBytes;
      const dstOff = y * rowBytes;
      dst.set(pixels.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  _captureSceneToCanvas(outW, outH, srcCam, { transparent = true } = {}) {
    const renderer = this.renderer;
    const prevXrEnabled = renderer.xr.enabled;
    const prevTarget = renderer.getRenderTarget();
    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();
    const prevBackdropVisible = this.simBackdrop ? this.simBackdrop.visible : false;

    const rt = new THREE.WebGLRenderTarget(outW, outH, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
    });

    try {
      renderer.xr.enabled = false;
      if (this.simBackdrop) {
        this.simBackdrop.visible = !transparent;
      }

      // Build an exact snapshot camera matching the live eye matrix & projection
      const snapCam = new THREE.Camera();
      snapCam.matrixAutoUpdate = false;
      if (srcCam) {
        srcCam.updateMatrixWorld(true);
        snapCam.matrixWorld.copy(srcCam.matrixWorld);
        snapCam.matrixWorldInverse.copy(srcCam.matrixWorldInverse);
        snapCam.projectionMatrix.copy(srcCam.projectionMatrix);
        if (srcCam.projectionMatrixInverse) {
          snapCam.projectionMatrixInverse.copy(srcCam.projectionMatrixInverse);
        }
      }

      renderer.setRenderTarget(rt);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.render(this.scene, snapCam);

      const pixels = new Uint8Array(outW * outH * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, outW, outH, pixels);
      return this._rgbaFlipYToCanvas(pixels, outW, outH);
    } catch (err) {
      console.warn('[ARRenderer] Scene capture failed:', err);
      return null;
    } finally {
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      if (this.simBackdrop) {
        this.simBackdrop.visible = prevBackdropVisible;
      }
      renderer.xr.enabled = prevXrEnabled;
      rt.dispose();
    }
  }

  _ensureCamBlitProgram(gl) {
    if (this._camBlitProg) return this._camBlitProg;
    const vsSrc = `
      attribute vec2 a_pos;
      varying vec2 v_uv;
      void main() {
        v_uv = a_pos * 0.5 + 0.5;
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }
    `;
    const fsSrc = `
      precision mediump float;
      uniform sampler2D u_tex;
      varying vec2 v_uv;
      void main() {
        gl_FragColor = texture2D(u_tex, v_uv);
      }
    `;
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );

    this._camBlitProg = {
      prog,
      vbo,
      aPos: gl.getAttribLocation(prog, 'a_pos'),
      uTex: gl.getUniformLocation(prog, 'u_tex'),
    };
    return this._camBlitProg;
  }

  _captureXRCameraCanvas(xrFrame) {
    if (!this.xrGlBinding || !this.xrRefSpace || !xrFrame) return null;
    const pose = xrFrame.getViewerPose(this.xrRefSpace);
    const view = pose && pose.views && pose.views[0];
    if (!view || !view.camera) return null;

    const camTex = this.xrGlBinding.getCameraImage(view.camera);
    const cw = view.camera.width || 0;
    const ch = view.camera.height || 0;
    if (!camTex || !cw || !ch) return null;

    const gl = this.renderer.getContext();
    const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevViewport = gl.getParameter(gl.VIEWPORT);

    // 1) Fast path: attach camTex directly to a temp FBO and readPixels
    const fbo = gl.createFramebuffer();
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, camTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        const pixels = new Uint8Array(cw * ch * 4);
        gl.readPixels(0, 0, cw, ch, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return this._rgbaFlipYToCanvas(pixels, cw, ch);
      }

      // 2) Fallback for read-only/non-renderable camera textures: blit via shader into an RGBA8 texture
      const dstTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, dstTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, cw, ch, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dstTex, 0);

      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        const blit = this._ensureCamBlitProgram(gl);
        gl.viewport(0, 0, cw, ch);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        gl.useProgram(blit.prog);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, camTex);
        gl.uniform1i(blit.uTex, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, blit.vbo);
        gl.enableVertexAttribArray(blit.aPos);
        gl.vertexAttribPointer(blit.aPos, 2, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        const pixels = new Uint8Array(cw * ch * 4);
        gl.readPixels(0, 0, cw, ch, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.deleteTexture(dstTex);
        return this._rgbaFlipYToCanvas(pixels, cw, ch);
      }
      gl.deleteTexture(dstTex);
      return null;
    } catch {
      return null;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.deleteFramebuffer(fbo);
      if (prevViewport) {
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      }
      this.renderer.resetState();
    }
  }
}
