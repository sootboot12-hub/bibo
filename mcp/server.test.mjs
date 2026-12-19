import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { decodeTrailFromHash, densifyRoute, encodeTrailToHash } from '../js/geo.js';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseSubmission, registerListings, validateGame } from './listings.mjs';

const client = new Client({ name: 'bibo-integration-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('server.mjs', import.meta.url))],
  env: { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ?? '', VIO_BASELINE: 'must-not-be-loaded.mjs' },
});
before(async () => client.connect(transport));
after(async () => client.close());
const call = (name, args = {}) => client.callTool({ name, arguments: args });
const origin = { lat: 12.97, lng: 77.59 };

test('initializes, lists tools and reads only known source resources', async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 7);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  const { structuredContent: data } = await call('bibo_catalog');
  assert.ok(data.objectClasses.includes('bicycle'));
  assert.equal(data.chapters.length, 6);
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map(r => r.uri).sort(), data.source.sort());
  const { contents } = await client.readResource({ uri: 'bibo://engine/geo.js' });
  assert.match(contents[0].text, /export function buildDemoTrail/);
  await assert.rejects(client.readResource({ uri: 'bibo://engine/other.js' }));
});

test('chapter QR decodes to the same playable link and game orb count', async () => {
  const response = await call('bibo_demo_trail', { origin, chapter: 2, headingDeg: 90, qr: true });
  const { url, checkpoints, orbCount } = response.structuredContent;
  assert.match(url, /^https:\/\/bibo\.run\/#trail=/);
  const image = response.content.find(item => item.type === 'image');
  const png = PNG.sync.read(Buffer.from(image.data, 'base64'));
  assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height).data, url);
  const decoded = decodeTrailFromHash(new URL(url).hash);
  assert.equal(decoded.checkpoints[0].label, 'Pier Steps');
  assert.equal(decoded.checkpoints.length, 6);
  assert.ok(checkpoints[0].lng > origin.lng);
  assert.equal(densifyRoute(decoded.checkpoints, 22).length, orbCount);
  const parsed = await call('bibo_inspect_trail', { link: url });
  assert.deepEqual(parsed.structuredContent.checkpoints, checkpoints);
});

test('Unicode, coordinate precision and custom vs routed links', async () => {
  const points = [{ ...origin, label: 'पहला 🍀' }, { lat: 12.971001, lng: 77.59, label: '終点' }];
  const created = await call('bibo_create_trail', { checkpoints: points });
  const trail = created.structuredContent;
  assert.equal(trail.mode, 'custom');
  assert.equal(trail.straightLineMeters, 111);
  assert.equal(trail.legs[0].bearingDeg, 0);
  assert.equal(trail.checkpoints[1].lat, 12.971);
  const { structuredContent } = await call('bibo_inspect_trail', { link: new URL(trail.url).hash });
  assert.equal(structuredContent.checkpoints[0].label, points[0].label);
  const routed = await call('bibo_create_trail', { checkpoints: points, mode: 'route' });
  assert.equal(routed.structuredContent.orbCount, null);
  assert.equal(decodeTrailFromHash(new URL(routed.structuredContent.url).hash).mode, 'route');
});

test('rejects malformed links, invalid inputs and excessive distances', async () => {
  for (const link of ['https://example.org/#trail=abcd', '#trail=bad',
    encodeTrailToHash('custom', [{ lat: -91, lng: 0 }])]) {
    assert.ok((await call('bibo_inspect_trail', { link })).isError);
  }
  for (const checkpoints of [[], [12], [{ lat: 0, lng: 181 }], [origin, { lat: 50, lng: 0 }],
    [{ lat: 0, lng: 179.99 }, { lat: 0, lng: -179.99 }]]) {
    assert.ok((await call('bibo_create_trail', { checkpoints })).isError);
  }
  assert.ok((await call('bibo_demo_trail', { origin, chapter: 0 })).isError);
});

test('runs only the fixed JS/Wasm tracking replay', async () => {
  const response = await call('bibo_test_tracking');
  assert.equal(response.structuredContent.passed, true);
  assert.match(response.structuredContent.report, /checks passed/);
  assert.ok((await call('bibo_test_tracking', { command: 'ignored' })).isError);
});

const sample = {
  title: 'Moon Jump', creator: 'example-dev',
  description: 'Hop over craters before sunrise.', url: 'https://example.org/moon',
};

test('default listing tools read the catalog and create a local, reviewable draft', async () => {
  const { structuredContent: { games } } = await call('bibo_list_games');
  assert.ok(games.some(game => game.url === 'https://bibo.run/'));
  const { structuredContent: draft } = await call('bibo_prepare_listing', sample);
  assert.equal(draft.previewId, undefined);
  const link = new URL(draft.reviewUrl);
  assert.equal(link.origin + link.pathname, 'https://github.com/sootboot12-hub/bibo.js/issues/new');
  assert.equal(link.searchParams.get('title'), draft.title);
  assert.equal(link.searchParams.get('body'), draft.body);
  const issue = { title: draft.title, body: draft.body.replaceAll('\n', '\r\n'), state: 'open', user: { login: sample.creator } };
  assert.deepEqual(parseSubmission(issue, games), sample);
  assert.throws(() => parseSubmission({ ...issue, user: { login: 'someone-else' } }, games));
  assert.throws(() => parseSubmission({ ...issue, state: 'closed' }, games));
  assert.throws(() => parseSubmission(issue, [sample]));
  assert.ok((await call('bibo_prepare_listing', games[0])).isError);
});

test('fixed trails require a public place and readable game data', async () => {
  const { structuredContent: trail } = await call('bibo_demo_trail', { origin });
  const game = { ...sample, url: trail.url };
  assert.ok((await call('bibo_prepare_listing', game)).isError);
  const result = await call('bibo_prepare_listing', { ...game, place: 'Test Park, Example City' });
  assert.equal(result.structuredContent.game.url, trail.url);
  for (const url of ['javascript:alert(1)', 'https://user:pass@example.org/', 'https://127.0.0.1/',
    'https://localhost/', 'https://bibo.run/#trail=bad', 'https://bibo.run/?chapter=100',
    'http://example.org', 'https://example.org/?token=private']) {
    assert.throws(() => validateGame({ ...sample, url }));
  }
  assert.throws(() => validateGame({ ...sample, title: 'test\nissue' }));
});

test('opt-in submission needs a current confirmed preview and cannot replay it', async () => {
  const posted = [];
  const api = new McpServer({ name: 'test', version: '1.0.0' });
  registerListings(api, { allowSubmit: true, post: async draft => {
    posted.push(draft);
    return 'https://example.org/issues/1';
  } });
  const peer = new Client({ name: 'publisher', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await api.connect(a);
  await peer.connect(b);
  try {
    const prepare = async () => (await peer.callTool({ name: 'bibo_prepare_listing', arguments: sample })).structuredContent;
    const submit = (previewId, confirmPublic) => peer.callTool({
      name: 'bibo_submit_game', arguments: { previewId, confirmPublic },
    });
    const previous = await prepare();
    const draft = await prepare();
    assert.ok((await submit(previous.previewId, true)).isError);
    assert.ok((await submit(draft.previewId, false)).isError);
    assert.equal(posted.length, 0);
    assert.equal((await submit(draft.previewId, true)).structuredContent.status, 'submitted for review');
    assert.ok((await submit(draft.previewId, true)).isError);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body, draft.body);
  } finally {
    await peer.close();
    await api.close();
  }
});

test('README QR opens the same chapter as the Arcade link', async () => {
  const png = PNG.sync.read(await readFile(new URL('../assets/harbor-mist-qr.png', import.meta.url)));
  const qr = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  const { structuredContent: { games } } = await call('bibo_list_games');
  assert.equal(qr.data, games.find(game => game.title === 'Harbor Mist Circuit').url);
  const { structuredContent: { chapters } } = await call('bibo_catalog');
  const id = Number(new URL(qr.data).searchParams.get('chapter'));
  assert.equal(chapters.find(chapter => chapter.id === id).name, 'HARBOR MIST CIRCUIT');
});
