<h1 align="center">Bibo.js</h1>
<p align="center"><strong>Turn a walk into an AR treasure hunt. Share it with one QR code.</strong></p>
<p align="center">
  <a href="https://bibo.run/?chapter=2">Play on your phone</a> ·
  <a href="https://bibo.run/games/">Explore the Arcade</a> ·
  <a href="#list-your-game">List your game</a> ·
  <a href="mcp/README.md">MCP tools</a>
</p>

<p align="center">
  <a href="https://bibo.run/?chapter=2"><img src="assets/art/bibo-city-adventure.jpg" width="64%" alt="Bibo follows a trail of golden orbs down a city street"></a>
  <a href="https://bibo.run/?chapter=2"><img src="assets/harbor-mist-qr.png" width="32%" alt="Scan to play Harbor Mist Circuit on bibo.run"></a>
</p>

**Scan the code or [tap here](https://bibo.run/?chapter=2).** Pick an open space, tap **Find Her**, and follow six markers from Pier Steps to Harbor Beacon. The trail starts near you. The browser handles the camera and location prompts. Check your surroundings before following a marker.

Bibo.js pairs a browser AR game with a local [Model Context Protocol server](mcp/README.md). Give your coding assistant a few checkpoints and it can hand back a playable link, a QR code and a breakdown of each leg. Already built a browser game? Bring your own link to the Arcade.

## Build your first trail

Use Node.js 22.7+ and npm. For Codex CLI, run these commands and start a new session.

```sh
git clone https://github.com/sootboot12-hub/bibo.js.git
cd bibo.js
npm ci --prefix mcp --ignore-scripts
codex mcp add bibo -- node "$PWD/mcp/server.mjs"
```

[Configure another MCP client](mcp/README.md#quick-start) or try this prompt in Codex.

> Use Bibo to make a three-stop mystery called The Last Signal. Ask me for three public checkpoints. Label them Dead Radio, Echo Bridge and The Last Signal. Show the distances and orb count, then give me a playable link and QR code. Keep it private for now.

The labels become in-game checkpoints. The QR code carries the trail itself, so a friend can scan it without cloning the repo. Anyone with the link can recover the coordinates.

## List your game

[**Bibo Arcade**](https://bibo.run/games/) accepts Bibo trail links and playable HTTPS browser games. Keep hosting your game wherever you like. The Arcade links players to your site and credits your GitHub account.

**1. Prepare a listing.** Replace the sample handle and URL in this prompt.

> Use `bibo_prepare_listing` for my game Moon Jump by example-dev at https://example.org/moon. The pitch is “Hop over craters before sunrise.” Show me the public draft and the GitHub review link. Wait for my approval.

**2. Check the draft.** For a fixed trail, include the public venue and city. Check every stop in person. Never submit home addresses, private coordinates, secret keys or signed links.

**3. Submit for review.** Open the returned link and submit the GitHub issue from your creator account. Or [enable direct submission](mcp/README.md#submit-from-mcp) and approve the preview through `bibo_submit_game`. The issue is public. A maintainer checks the game and merges approved listings into the [catalog](games/catalog.json).

## Look under the hood

| Experiment | Start here |
| --- | --- |
| Turn GPS points into collectible orbs | [Trail geometry and share links](js/geo.js) |
| Track the ground with a phone camera | [Gyro-assisted tracking](js/visual-slam.js) · [Rust patch matcher](wasm/klt.rs) |
| Compare JavaScript and Wasm on your device | [Live profiler](https://bibo.run/?profile=1) · [Benchmark guide](wasm/README.md) |
| Explore object detection and pose models | [Vision worker](js/yolo-worker.js) |
| Build an assistant integration | [MCP server](mcp/server.mjs) · [Integration tests](mcp/server.test.mjs) |

```sh
npm test --prefix mcp
node tests/tracking.mjs --bench
```

**Got a better trail idea?** Try it with a friend, then [bring it to the Arcade](#list-your-game).

## Contributors

[@sootboot12-hub](https://github.com/sootboot12-hub) and [Rocket (@rocket897)](https://github.com/rocket897)

AI assistants used during development include Claude, ChatGPT, Qwen and DeepSeek.
