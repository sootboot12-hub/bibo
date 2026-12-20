<div align="center">

<img src="assets/art/bibo-app-icon.jpg" width="84" alt="Bibo.js icon" />

# Bibo.js

### A zero-install 6DoF WebAR game powered by a 17 KB `#![no_std]` Rust/Wasm VIO engine, in-browser YOLO vision, and an MCP server.

**Bibo's wife is missing. Scan the QR code, crumple the Missing Poster over your live phone camera, and walk down your real street fighting sky monsters.**

<p>
  <a href="https://bibo.run/"><img src="https://img.shields.io/badge/Play%20Live-bibo.run-ff4d1a?style=for-the-badge" alt="Play Live on bibo.run" /></a>
  <a href="wasm/klt.rs"><img src="https://img.shields.io/badge/Rust%2FWasm%20VIO-17.3%20KB%20no__std-000000?style=for-the-badge&logo=rust&logoColor=white" alt="Rust/Wasm VIO 17.3 KB no_std" /></a>
  <a href="js/yolo-worker.js"><img src="https://img.shields.io/badge/In--Browser-YOLOv10n%20%2B%20Pose-f4b400?style=for-the-badge" alt="In-Browser YOLOv10n and Pose" /></a>
  <a href="mcp/README.md"><img src="https://img.shields.io/badge/MCP-Server%20Included-1f6e43?style=for-the-badge" alt="MCP Server Included" /></a>
</p>

<p>
  <a href="https://bibo.run/?chapter=2"><strong>Play Harbor Mist Now</strong></a> ·
  <a href="https://bibo.run/games/"><strong>Bibo Arcade</strong></a> ·
  <a href="#build-your-own-ar-game-sdk"><strong>AR SDK</strong></a> ·
  <a href="#real-benchmarks-rustwasm-vs-javascript"><strong>Benchmarks</strong></a> ·
  <a href="#build-an-ar-trail-with-ai-mcp"><strong>MCP Quickstart</strong></a> ·
  <a href="CONTRIBUTING.md"><strong>Contribute</strong></a>
</p>

<br />

<p>
  <a href="https://bibo.run/?chapter=2"><img src="assets/art/bibo-city-adventure.jpg" width="64%" alt="Bibo following a trail of glowing golden orbs down a sunlit city street" /></a>
  <a href="https://bibo.run/?chapter=2"><img src="assets/harbor-mist-qr.png" width="32%" alt="Scan to launch Harbor Mist Circuit on bibo.run" /></a>
</p>

<sub><strong>Point your phone camera at the QR code</strong> (or <a href="https://bibo.run/?chapter=2">tap here</a>), step outside, and tap <strong>FIND HER</strong>. No App Store. No download. Works on Android &amp; iOS.<br />Always watch your surroundings while walking.</sub>

</div>

---

## Wait — this is a static webpage?!

Yes. No bundler, no app store, no backend required to play. Clone it and serve static files — or just open **[bibo.run](https://bibo.run/)**.

Under the Paper-Mario-meets-indie-zine art sits a full mobile AR stack built from scratch in plain ES modules + Rust/Wasm:

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🦀 17.3 KB <code>#![no_std]</code> Rust/Wasm 6DoF VIO</h3>
      <p>Works on <strong>iOS Safari &amp; non-WebXR Android</strong>. Tracks real metric ground translation from camera frames + gyro using a single batched Wasm call per frame — zero heap allocations, automatic shutter-latency &amp; lens-FOV self-calibration, and <strong>10.3× lower p99 tail latency</strong> than the original JS tracker.</p>
    </td>
    <td width="50%" valign="top">
      <h3>👁️ On-Device YOLO Radar &amp; Pose</h3>
      <p>Runs <strong>YOLOv10n</strong> object detection and <strong>YOLOv8n-Pose</strong> skeleton tracking inside a dedicated Web Worker via ONNX Runtime. Detects cars, cyclists, and people directly on your phone — zero camera frames ever leave your device.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🤖 Built-in MCP Server + QR Trails</h3>
      <p>Ask Claude, Codex, or any MCP client to design a neighborhood mystery walk. It encodes every checkpoint into a serverless URL hash and hands you a scannable QR code — your friend scans it and plays immediately.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🛡️ Privacy-First Real-World Multiplayer</h3>
      <p>Nearby walkers pair up at verified public landmarks (parks, plazas, transit stops) via mutual consent and physical in-person QR / 6-character handshakes. Exact GPS coordinates are never sent to other players.</p>
    </td>
  </tr>
</table>

<div align="center">
  <table>
    <tr>
      <td align="center" width="33%">
        <img src="assets/art/missing-wife-street.jpg" alt="Missing Bibo's Wife street poster" /><br />
        <sub><strong>The Premise</strong> · Crumple the Missing Poster live over your camera</sub>
      </td>
      <td align="center" width="33%">
        <img src="assets/art/bibo-duo-meetup.jpg" alt="Two Bibos meeting at a Golden Beacon" /><br />
        <sub><strong>Golden Beacons</strong> · Meet nearby walkers at verified public spots</sub>
      </td>
      <td align="center" width="33%">
        <img src="assets/comics/issue1-p1-cover.jpg" alt="Bibo manga comic Issue 1 cover" /><br />
        <sub><strong>Lore &amp; Arcade</strong> · Manga issues, unlockable gear &amp; playable games</sub>
      </td>
    </tr>
  </table>
</div>

---

## Real Benchmarks: Rust/Wasm vs. JavaScript

The full 160×120 ground-plane Visual-Inertial Odometry pipeline (`RGBA → gray`, gyro-predicted forward/backward Lucas–Kanade with separable row-cached bilinear sampling, ground-plane ray unprojection, median/MAD consensus, Shi-Tomasi corner seeding, and calibration residuals) lives in [wasm/klt.rs](wasm/klt.rs) (`17.3 KB` compiled).

Reproduce on your own machine with `node tests/tracking.mjs --bench` (2,000 interleaved synthetic frames per backend, excluding canvas readback/rendering):

| Backend | p50 | p95 | p99 | vs. Original JS |
| --- | ---: | ---: | ---: | ---: |
| Original JS (`bc3d9b5`) | `0.619 ms` | `1.168 ms` | `2.021 ms` | `1.0×` |
| Optimized JS fallback | `0.289 ms` | `0.318 ms` | `0.878 ms` | `2.1×` p50 · `2.3×` p99 |
| **Full-Pipeline Rust/Wasm (`js/klt.wasm`)** | **`0.144 ms`** | **`0.162 ms`** | **`0.197 ms`** | **`4.3×` p50 · `10.3×` p99** |

Want to compare live on your own phone? Open [`bibo.run/?profile=1`](https://bibo.run/?profile=1) (Wasm) vs. [`bibo.run/?profile=1&tracking=js`](https://bibo.run/?profile=1&tracking=js) (JS) and watch the on-screen FPS and p95 frame/track telemetry.

---

## Architecture at a Glance

```mermaid
flowchart LR
    CAM["📱 Phone Camera + IMU"] --> VIO["🦀 Rust/Wasm 6DoF VIO<br/>wasm/klt.rs (17.3 KB no_std)"]
    CAM --> YOLO["👁️ ONNX YOLO Worker<br/>js/yolo-worker.js"]
    GPS["🛰️ GPS + Walking Routes<br/>js/geo.js"] --> AR["🎮 Three.js WebAR Stage<br/>js/ar-renderer.js"]
    VIO --> AR
    YOLO --> AR
    MCP["🤖 Local MCP Server<br/>mcp/server.mjs"] -->|"Serverless #trail= URL + QR"| AR
    DUO["⭐ Golden Beacon Matchmaking<br/>js/duo-match.js"] --> AR
```

---

## Build Your Own AR Game (SDK)

Want to use Bibo's **17.3 KB Rust/Wasm 6DoF VIO** (works on iOS Safari without WebXR!) in your own browser AR game? Import [`sdk/bibo.js`](sdk/bibo.js) — zero build step:

```js
import { createBiboAR } from 'https://bibo.run/sdk/bibo.js';

const ar = await createBiboAR({ vio: 'wasm' });
const orb = ar.spawnOrb({ ahead: 3, y: 1.2, onTap: () => orb.remove() });
ar.onStep(({ steps }) => console.log('Real steps walked:', steps));
```

- **Try the live 35-line starter:** [**ORB POP AR (`examples/hello-ar/`)**](https://bibo.run/examples/hello-ar/) · [Source](examples/hello-ar/index.html)
- **Contribute or ship to Bibo Arcade:** See [**CONTRIBUTING.md**](CONTRIBUTING.md) (PRs to `games/catalog.json` are automatically validated by CI).

---

## Build an AR Trail with AI (MCP)

Requires **Node.js 22.7+**. Register the local [Model Context Protocol server](mcp/README.md) in 4 lines:

```sh
git clone https://github.com/sootboot12-hub/bibo.js.git
cd bibo.js
npm ci --prefix mcp --ignore-scripts
codex mcp add bibo -- node "$PWD/mcp/server.mjs"
```

Using Claude Desktop, Cursor, or another MCP client? See [mcp/README.md](mcp/README.md#quick-start) for the JSON snippet.

Then try this prompt:

> Use Bibo to make a three-stop mystery called **The Last Signal**. Ask me for three public checkpoints. Label them *Dead Radio*, *Echo Bridge*, and *The Last Signal*. Show the distances and orb count, then give me a playable link and QR code. Keep it private for now.

Your assistant returns a breakdown of every leg plus a **scannable QR code** containing the entire trail — no hosting or repo clone needed for your friends to play. *(Note: trail links encode coordinates directly in the URL fragment, so anyone with the link can decode them.)*

---

## List Your Game in Bibo Arcade

Built a Bibo trail or your own playable HTTPS browser game? [**Bibo Arcade**](https://bibo.run/games/) showcases community games, links straight to your host, and credits your GitHub handle.

1. **Generate a listing draft** via MCP (swap in your handle & URL):
   > Use `bibo_prepare_listing` for my game *Moon Jump* by `example-dev` at `https://example.org/moon`. The pitch is “Hop over craters before sunrise.” Show me the public draft and the GitHub review link. Wait for my approval.
2. **Verify safety & venue:** For fixed trails, include the public venue/city and walk every stop in person. Never submit home addresses, private coordinates, secrets, or signed links.
3. **Submit for review:** Open the generated GitHub issue link (or [enable direct submission](mcp/README.md#submit-from-mcp) via `bibo_submit_game`). Approved games are merged into [`games/catalog.json`](games/catalog.json).

---

## Hack on It Locally

Zero build step for JS/CSS/HTML — serve the directory over HTTPS (or `localhost`), or run the tests & Rust/Wasm benchmark directly:

```sh
# Run SDK & Arcade catalog validation
node tests/sdk.mjs

# Run MCP integration tests
npm test --prefix mcp

# Run VIO parity tests + JS vs. Rust/Wasm benchmark
node tests/tracking.mjs --bench

# Rebuild js/klt.wasm from Rust (requires rustc + wasm32-unknown-unknown target)
sh wasm/build.sh
```

### Explore the Codebase

| What you want to see | File(s) |
| --- | --- |
| Zero-build 6DoF WebAR Developer SDK & starter | [sdk/bibo.js](sdk/bibo.js) · [examples/hello-ar/index.html](examples/hello-ar/index.html) · [CONTRIBUTING.md](CONTRIBUTING.md) |
| 17.3 KB `#![no_std]` Rust/Wasm VIO engine | [wasm/klt.rs](wasm/klt.rs) · [wasm/build.sh](wasm/build.sh) · [wasm/README.md](wasm/README.md) |
| Gyro-guided ground-plane VIO & Wasm bridge | [js/visual-slam.js](js/visual-slam.js) · [tests/tracking.mjs](tests/tracking.mjs) |
| In-browser YOLOv10n & YOLOv8n-Pose worker | [js/yolo-worker.js](js/yolo-worker.js) · [js/yolo-detector.js](js/yolo-detector.js) |
| Three.js WebAR stage, monsters & weapons | [js/ar-renderer.js](js/ar-renderer.js) · [js/sky-creatures.js](js/sky-creatures.js) · [js/weapon-throw.js](js/weapon-throw.js) |
| Serverless trail geometry & QR hash links | [js/geo.js](js/geo.js) · [js/qr-handshake.js](js/qr-handshake.js) |
| Privacy-first Golden Beacon multiplayer | [js/duo-match.js](js/duo-match.js) · [supabase/](supabase/) |
| Local MCP server & tool suite | [mcp/server.mjs](mcp/server.mjs) · [mcp/server.test.mjs](mcp/server.test.mjs) |
| Offline-first Service Worker PWA | [sw.js](sw.js) · [manifest.json](manifest.json) |

---

## Contributors

Built by **[@sootboot12-hub](https://github.com/sootboot12-hub)** and **[Rocket (@rocket897)](https://github.com/rocket897)**.

AI assistants used during development include Claude, ChatGPT, Gemini, Qwen, and DeepSeek.

<div align="center">
  <br />
  <strong>Walked a trail with Bibo?</strong> Drop a ⭐ on the repo or <a href="#list-your-game-in-bibo-arcade">submit your own game to Bibo Arcade</a>!
</div>
