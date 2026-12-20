# Bibo camera tracking

The standard camera path uses Rust for the full 160×120 `GroundPlaneVIO` frame pipeline: RGBA-to-grayscale conversion, gyro-predicted forward/backward Lucas–Kanade tracking, ground-plane ray unprojection, median/MAD consensus, Shi-Tomasi corner seeding, and calibration residuals. JavaScript owns canvas capture, quaternion history, and online latency/FOV step updates. The RGBA, grayscale, feature, and output buffers are views into one WebAssembly instance per tracker. The grayscale frame views swap after each update, and the only JS-to-Wasm state handoff is copying the previous frame and active features when upgrading mid-run.

The game loads the module asynchronously on the first gyro-assisted camera update. It continues in JavaScript if the load fails or the kernel traps. Native WebXR and the orientation-free optical flow path bypass this module.

## Build and test

The static site serves the built `js/klt.wasm` directly. Rebuild it whenever `klt.rs` changes. Use Rust with the `wasm32-unknown-unknown` target and Node 22.7 or later. From the repository root run

```sh
sh wasm/build.sh
node tests/tracking.mjs --bench
```

To include the original tracker in the comparison, use a temporary copy from before this change.

```sh
tmpdir=$(mktemp -d)
git show bc3d9b5:js/visual-slam.js > "$tmpdir/reference.mjs"
VIO_BASELINE="$tmpdir/reference.mjs" node tests/tracking.mjs --bench
rm "$tmpdir/reference.mjs"
rmdir "$tmpdir"
```

The benchmark interleaves 2,000 updates per tracker after 400 warm-up frames. It uses precomputed moving textures and skips camera readback, rendering and UI work. Timing varies with CPU load and temperature. Omit `--bench` for correctness checks only.

## Compare live runs

Open the same build with `?profile=1` and then `?profile=1&tracking=js`. Keep the device, scene and YOLO settings the same. Compare windows labelled **Wasm** and **JS**. **XR** and **Flow** use separate tracking paths.

Every three seconds the performance bar shows FPS and the 95th percentile of frame intervals and completed VIO update times, in milliseconds. The tracking measurement includes canvas capture and excludes skipped updates. Lower frame intervals at the same display refresh rate indicate fewer long frames. Timings stay on the device.
