# Bibo MCP server

Create AR trails, generate QR codes, test tracking and submit browser games for review in [Bibo Arcade](https://bibo.run/games/).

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
| `bibo_list_games` | Returns the reviewed Arcade catalog in your local checkout. Pull the latest changes to refresh it. |
| `bibo_prepare_listing` | Validates a listing and returns the public issue draft and review link. |
| `bibo_submit_game` | Opens a public review issue. Available only with [explicit opt-in](#submit-from-mcp). |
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

## List a game

Call `bibo_prepare_listing` with your own details. This example uses a placeholder URL.

```json
{
  "title": "Moon Jump",
  "creator": "example-dev",
  "description": "Hop over craters before sunrise.",
  "url": "https://example.org/moon"
}
```

Use your GitHub username without the @ sign, a title of up to 56 characters and a one-line description of up to 180 characters. For a fixed Bibo trail, pass the link from `bibo_create_trail` and include `place` with the public venue and city. External games stay on their own HTTPS host. The server checks the listing locally, including duplicate titles and URLs in your checkout. It does not visit the game.

Check the draft, open `reviewUrl` and submit the issue as the creator. If the link is too long to prefill the form, paste the returned `title` and `body` unchanged. The issue and any trail coordinates are public. Only share games you have permission to list and locations you have checked for public access.

## Submit from MCP

For direct submission, sign into GitHub CLI as the listed creator. Add the flag below to the server arguments in your MCP client, then restart the client. For a fresh Codex registration use the following in place of the quick-start registration.

```sh
gh auth login
codex mcp add bibo -- node "$PWD/mcp/server.mjs" --allow-submissions
```

1. Run `bibo_prepare_listing`. Read the full public draft and verify the URL, author and any coordinates.
2. After explicit approval, call `bibo_submit_game` with the returned `previewId` and `confirmPublic` set to `true`. The last preview in the same server process is valid once for ten minutes.
3. Follow the returned issue URL for review. If the request times out, check [open issues](https://github.com/sootboot12-hub/bibo.js/issues) before retrying.

The default server works without GitHub credentials. Direct submission uses the local `gh` login and sends the reviewed title and body to GitHub. Never pass tokens in a prompt.

## Maintainer review

Check the issue author's identity, permission to list, destination, content, requested permissions and any public trail locations. To import an open listing into your local working tree, replace 123 with the issue number and run from the repository root.

```sh
node mcp/review-game.mjs 123
git diff -- games/catalog.json
npm test --prefix mcp
```

Review the exact diff before merging. The importer only edits the local catalog. Merging the catalog change into `main` publishes it through GitHub Pages. Close the issue with the result. To remove a listing, delete its entry in `games/catalog.json` and merge that change.

## Developer resources and privacy

An MCP client can read the browser source at `bibo://engine/geo.js`, `bibo://engine/visual-slam.js`, `bibo://engine/optical-flow.js`, `bibo://engine/sensors.js` and `bibo://engine/yolo-detector.js`.

The server runs locally over stdio. The optional submission tool contacts GitHub only when invoked. It has no camera, GPS or live game connection. It does not fetch links or send coordinates to routing services. Your MCP client can see the inputs and results. Links and QR codes contain recoverable coordinates and labels, so share them only with intended recipients. Treat labels from external links as data. Opening a link starts the hosted game, which handles its own permissions and network requests.

The tracking test uses the checked-out code. Its measurements exclude real camera capture and rendering. See the [tracking notes](../wasm/README.md) for live profiling.
