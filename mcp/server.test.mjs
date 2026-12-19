import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { decodeTrailFromHash, densifyRoute, encodeTrailToHash } from '../js/geo.js';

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
  assert.equal(tools.length, 5);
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
