// Bibo.js Developer SDK v1 — Zero-Build 6DoF Browser AR Engine
// Wraps live camera, IMU sensors, 17 KB #![no_std] Rust/Wasm GroundPlaneVIO,
// Three.js rendering, and tap raycasting into a ~30-line game API.

import * as THREE from 'three';
import { GroundPlaneVIO } from '../js/visual-slam.js?v=5';
import { OpticalFlowStabilizer } from '../js/optical-flow.js?v=22';
import { SensorController } from '../js/sensors.js?v=41';
import {
  angleDeltaDeg,
  bearingDeg,
  decodeTrailFromHash,
  densifyRoute,
  encodeTrailToHash,
  haversineDistance,
  latLngToLocalENU,
  offsetLatLng,
} from '../js/geo.js?v=48';

import { validateArcadeCatalog } from './catalog.js';

export {
  GroundPlaneVIO,
  OpticalFlowStabilizer,
  SensorController,
  angleDeltaDeg,
  bearingDeg,
  decodeTrailFromHash,
  densifyRoute,
  encodeTrailToHash,
  haversineDistance,
  latLngToLocalENU,
  offsetLatLng,
  validateArcadeCatalog,
};

/**
 * Boot a ready-to-use 6DoF WebAR world inside any DOM container.
 * Uses Rust/Wasm GroundPlaneVIO on mobile camera+IMU, OpticalFlow when IMU is absent,
 * and pointer drag-to-look fallback on desktop browsers.
 */
export async function createBiboAR({
  container = typeof document !== 'undefined' ? document.body : null,
  fov = 64,
  eyeHeight = 1.65,
  vio = 'wasm',
} = {}) {
  if (!container) {
    throw new Error('createBiboAR requires a DOM container element.');
  }

  const stage = document.createElement('div');
  stage.style.cssText = 'position:fixed;inset:0;overflow:hidden;background:#141914;touch-action:none;';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity 0.25s ease;';

  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';

  stage.appendChild(video);
  stage.appendChild(canvas);
  container.appendChild(stage);

  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(fov, window.innerWidth / Math.max(1, window.innerHeight), 0.1, 150);
  camera.position.set(0, eyeHeight, 0);

  const ambient = new THREE.AmbientLight(0xfff6e5, 0.95);
  const sun = new THREE.DirectionalLight(0xffffff, 1.15);
  sun.position.set(6, 12, 5);
  scene.add(ambient, sun);

  // Subtle ground grid shown only when camera feed is unavailable (desktop preview mode)
  const grid = new THREE.GridHelper(32, 32, 0xff4d1a, 0x2c362c);
  grid.position.y = 0;
  scene.add(grid);

  const world = new THREE.Group();
  scene.add(world);

  const vioTracker = new GroundPlaneVIO(160, 120);
  const flowTracker = new OpticalFlowStabilizer(64, 48);
  let lastSteps = 0;
  const stepListeners = new Set();
  const frameListeners = new Set();

  const sensors = new SensorController(video, () => {
    if (sensors.steps > lastSteps) {
      lastSteps = sensors.steps;
      for (const fn of stepListeners) {
        try {
          fn({ steps: sensors.steps, position: sensors.position });
        } catch {
          // ignore listener errors
        }
      }
    }
  });

  // Start camera + IMU + Rust/Wasm VIO
  sensors.setMode('live');
  const sensorRes = await sensors.startLiveSensors();
  if (sensorRes.camera) {
    video.style.opacity = '1';
    grid.visible = false;
  }
  if (vio !== 'js') {
    void vioTracker.enableWasm();
  }

  // Interactive object registry + screen-space tap raycaster
  const tapTargets = [];
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  // Desktop drag-to-look fallback when device has no gyroscope
  let manualYaw = 0;
  let manualPitch = -0.14;
  let dragging = false;
  let downX = 0;
  let downY = 0;
  let movedDist = 0;

  const onPointerDown = (e) => {
    dragging = true;
    downX = e.clientX;
    downY = e.clientY;
    movedDist = 0;
  };
  const onPointerMove = (e) => {
    if (!dragging || sensors.hasOrientation) return;
    const dx = e.clientX - downX;
    const dy = e.clientY - downY;
    downX = e.clientX;
    downY = e.clientY;
    movedDist += Math.hypot(dx, dy);
    manualYaw -= dx * 0.005;
    manualPitch = Math.max(-1.1, Math.min(1.1, manualPitch - dy * 0.004));
  };
  const onPointerUp = (e) => {
    dragging = false;
    if (movedDist > 12 || tapTargets.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(
      tapTargets.map((t) => t.object),
      true
    );
    if (!hits.length) return;
    let hitObj = hits[0].object;
    while (hitObj) {
      const entry = tapTargets.find((t) => t.object === hitObj);
      if (entry) {
        entry.onTap({ object: entry.object, distance: hits[0].distance, point: hits[0].point });
        break;
      }
      hitObj = hitObj.parent;
    }
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);

  const onResize = () => {
    camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  };
  window.addEventListener('resize', onResize);

  const forwardVec = new THREE.Vector3();
  const rightVec = new THREE.Vector3();
  const placeRelative = (obj, { ahead = 3, right = 0, y = 1.1 } = {}) => {
    camera.getWorldDirection(forwardVec);
    forwardVec.y = 0;
    if (forwardVec.lengthSq() < 1e-4) forwardVec.set(0, 0, -1);
    forwardVec.normalize();
    rightVec.crossVectors(forwardVec, THREE.Object3D.DEFAULT_UP).normalize();
    obj.position.set(
      camera.position.x + forwardVec.x * ahead + rightVec.x * right,
      y,
      camera.position.z + forwardVec.z * ahead + rightVec.z * right
    );
    return obj;
  };

  const add = (object, { onTap = null } = {}) => {
    world.add(object);
    if (typeof onTap === 'function') {
      tapTargets.push({ object, onTap });
    }
    return {
      object,
      remove: () => {
        world.remove(object);
        const idx = tapTargets.findIndex((t) => t.object === object);
        if (idx >= 0) tapTargets.splice(idx, 1);
      },
    };
  };

  const spawnOrb = ({ color = 0xf4b400, radius = 0.28, ahead = 3.2, right = 0, y = 1.2, onTap = null } = {}) => {
    const mesh = new THREE.Mesh(
      new THREE.OctahedronGeometry(radius, 0),
      new THREE.MeshStandardMaterial({ color, roughness: 0.25, metalness: 0.15, emissive: color, emissiveIntensity: 0.22 })
    );
    placeRelative(mesh, { ahead, right, y });
    return add(mesh, { onTap });
  };

  const spawnBox = ({ color = 0xff2e17, size = 0.45, ahead = 3.2, right = 0, y = 0.8, onTap = null } = {}) => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(size, size, size),
      new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.1 })
    );
    placeRelative(mesh, { ahead, right, y });
    return add(mesh, { onTap });
  };

  const spawnSprite = ({ url, size = 1.2, ahead = 3.5, right = 0, y = 0.7, onTap = null } = {}) => {
    const tex = new THREE.TextureLoader().load(url);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true }));
    sprite.scale.set(size, size, 1);
    placeRelative(sprite, { ahead, right, y });
    return add(sprite, { onTap });
  };

  let lastTime = performance.now();
  const startTime = lastTime;
  let lastVioState = { east: 0, north: 0, locked: false, inliers: 0 };
  let destroyed = false;
  let rafId = 0;

  const euler = new THREE.Euler(0, 0, 0, 'YXZ');

  const tick = (now) => {
    if (destroyed) return;
    const dt = Math.min(0.1, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    const elapsed = (now - startTime) / 1000;

    if (sensors.hasOrientation && sensors.cameraQuaternion) {
      const q = sensors.cameraQuaternion;
      camera.quaternion.set(q.x, q.y, q.z, q.w);
      if (sensors.cameraActive) {
        lastVioState = vioTracker.update(video, q, camera.fov, eyeHeight);
        camera.position.set(lastVioState.east, eyeHeight, -lastVioState.north);
      }
    } else {
      if (sensors.cameraActive) {
        const flow = flowTracker.sample(video, camera.fov);
        if (!flow.skipped && flow.confidence > 0.2) {
          manualYaw -= (flow.deltaYawDeg * Math.PI) / 180;
          manualPitch = Math.max(-1.1, Math.min(1.1, manualPitch + (flow.deltaPitchDeg * Math.PI) / 180));
        }
      }
      euler.set(manualPitch, manualYaw, 0);
      camera.quaternion.setFromEuler(euler);
    }

    for (const fn of frameListeners) {
      try {
        fn({
          dt,
          elapsed,
          vio: { backend: sensors.hasOrientation ? vioTracker.backend : 'Preview', ...lastVioState },
          steps: sensors.steps,
          heading: sensors.heading,
          position: sensors.position,
        });
      } catch {
        // ignore listener errors
      }
    }

    renderer.render(scene, camera);
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);

  return {
    THREE,
    scene,
    camera,
    renderer,
    world,
    sensors,
    vio: vioTracker,
    add,
    spawnOrb,
    spawnBox,
    spawnSprite,
    onFrame: (fn) => {
      frameListeners.add(fn);
      return () => frameListeners.delete(fn);
    },
    onStep: (fn) => {
      stepListeners.add(fn);
      return () => stepListeners.delete(fn);
    },
    getTrackingState: () => ({
      backend: sensors.hasOrientation ? vioTracker.backend : 'Preview',
      cameraActive: sensors.cameraActive,
      ...lastVioState,
    }),
    destroy: () => {
      destroyed = true;
      cancelAnimationFrame(rafId);
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('resize', onResize);
      renderer.dispose();
      stage.remove();
    },
  };
}
