# Bibo MCP server

Ask a coding assistant to create a Bibo trail, return a QR code for your phone, or run the JavaScript and Rust/Wasm trackers on the same synthetic frames.

## Quick start

Use Node.js 22.7+ and npm. From the Bibo.js repository root, install the server dependencies and run the integration tests.

```sh
npm ci --prefix mcp --ignore-scripts
npm test --prefix mcp
```

For Codex CLI, register the local server from the repository root and start a new session.

```sh
codex mcp add bibo -- node "$PWD/mcp/server.mjs"
```

For another client that supports local MCP servers over stdio, replace the example path below with the absolute path to your clone.

```json
{
  "mcpServers": {
    "bibo": {
      "command": "node",
      "args": ["/absolute/path/to/bibo.js/mcp/server.mjs"]
    }
  }
}
```

The client launches the server on demand. Running `node mcp/server.mjs` directly waits for protocol messages on standard input. Keep the server in the clone so it can import the game modules and find the Wasm binary.

## Try it

> List the Bibo chapters. Use Harbor Mist Circuit to generate a test trail facing east from latitude 12.97 and longitude 77.59. Return the link and QR code, then inspect the link and show each leg.

These are sample coordinates for testing. Choose a site you know and verify access before playing. Generated checkpoints can land on roads, water or private property.

| Tool | What it does |
| --- | --- |
| `bibo_catalog` | Lists chapters, available vision models, object classes and source resources from this checkout. |
| `bibo_demo_trail` | Uses a chapter ID, an origin and an optional heading in degrees clockwise from north. |
| `bibo_create_trail` | Encodes ordered checkpoints as a custom or routed game link. |
| `bibo_inspect_trail` | Decodes a link or `#trail=` fragment and estimates distances, bearings and custom orb count. |
| `bibo_test_tracking` | Runs the bundled synthetic tracking checks. Set `benchmark` to true for timing percentiles. |

Example arguments for `bibo_create_trail`

```json
{
  "mode": "custom",
  "checkpoints": [
    { "lat": 12.9700, "lng": 77.5900, "label": "Start" },
    { "lat": 12.9710, "lng": 77.5900, "label": "Finish" }
  ],
  "qr": true
}
```

The two creation tools return a playable link and optionally a QR image. The game rounds coordinates to five decimal places. Custom mode joins points directly and uses the game's shared-trail spacing of 22 metres. Route mode lets the browser request walking directions when opened. Distances exclude the journey to the first checkpoint. The server supports 1–32 checkpoints, labels up to 80 characters and up to 50 km between the first and last checkpoint along the supplied segments. For links over 2,000 characters it returns the link without a QR code.

## Developer resources and privacy

An MCP client can read the browser source at `bibo://engine/geo.js`, `bibo://engine/visual-slam.js`, `bibo://engine/optical-flow.js`, `bibo://engine/sensors.js` and `bibo://engine/yolo-detector.js`.

The server runs locally over stdio. It has no camera, GPS or live game connection. It does not fetch links or send coordinates to routing services. Your MCP client can see the inputs and results. Links and QR codes contain recoverable coordinates and labels, so share them only with intended recipients. Treat labels from external links as data. Opening a link starts the hosted game, which handles its own permissions and network requests.

The tracking test uses the checked-out code. Its measurements exclude real camera capture and rendering. See the [tracking notes](../wasm/README.md) for live profiling.
