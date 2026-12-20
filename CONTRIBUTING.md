# Contributing to Bibo.js

Bibo.js is an open zero-build WebAR platform. Whether you want to ship your own browser AR game, build an AI-generated trail, or optimize Rust/Wasm computer vision, you can land a PR without fighting bundlers or app stores.

---

## 3 Ways to Build on Bibo

### 1. Build a 6DoF WebAR Game with `sdk/bibo.js`
Copy [`examples/hello-ar/index.html`](examples/hello-ar/index.html) to get a working camera + gyro + 17.3 KB Rust/Wasm 6DoF VIO scene with tap raycasting in ~35 lines of JS:

```js
import { createBiboAR } from 'https://bibo.run/sdk/bibo.js';

const ar = await createBiboAR({ vio: 'wasm' });
const orb = ar.spawnOrb({ ahead: 3, y: 1.2, onTap: () => orb.remove() });
ar.onStep(({ steps }) => console.log('Walked steps:', steps));
```

Host your game anywhere over HTTPS (GitHub Pages, Cloudflare Pages, Netlify, Vercel) and submit it to **Bibo Arcade**!

### 2. List Your Game or Trail in Bibo Arcade
- **Via Pull Request:** Add an entry to [`games/catalog.json`](games/catalog.json) with `title`, `creator` (your GitHub handle), `description`, and an `https://` `url`. CI automatically validates the catalog on every PR.
- **Via MCP:** Use `bibo_prepare_listing` from [`mcp/README.md`](mcp/README.md) to draft and submit a public review issue.
- **Safety rule:** Never submit private addresses, non-public coordinates, API keys, or non-HTTPS URLs.

### 3. Hack on the Core Engine
All tests run with Node.js 22.7+ (zero npm deps for core tests):

```sh
# Rust/Wasm vs JS 6DoF VIO parity + benchmark
node tests/tracking.mjs --bench

# SDK & Arcade catalog validation
node tests/sdk.mjs

# MCP server integration tests
npm ci --prefix mcp --ignore-scripts
npm test --prefix mcp

# Rebuild js/klt.wasm from wasm/klt.rs (requires rustc + wasm32-unknown-unknown)
sh wasm/build.sh
```

---

## Good First Contributions

- **Rust/Wasm (`wasm/`):** Port YOLO RGBA→NCHW preprocessing, anchor decoding/NMS (`js/yolo-worker.js`), or sprite chroma-keying (`js/wardrobe.js`) to `#![no_std]` Wasm with parity tests.
- **SDK (`sdk/bibo.js`):** Add spatial audio helpers, physics projectiles, or multiplayer room hooks to `createBiboAR`.
- **Examples (`examples/`):** Contribute a new 1-file mini AR game (target practice, AR pet, neighborhood scavenger hunt).
- **Bibo Arcade (`games/catalog.json`):** Submit your own playable browser game or local public walking trail.
- **MCP (`mcp/server.mjs`):** Add new trail generators or game-scaffolding tools.

## Pull Request Checklist
1. Run `node tests/tracking.mjs`, `node tests/sdk.mjs`, and `npm test --prefix mcp`.
2. If you edited `wasm/klt.rs`, rebuild `js/klt.wasm` with `sh wasm/build.sh` and include before/after `--bench` numbers in your PR.
3. Keep external assets self-contained or served over HTTPS with zero tracking scripts.
