// Run with Node 22.7+ (no npm dependencies).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { validateArcadeCatalog } from '../sdk/catalog.js';

// 1) Verify real games/catalog.json passes Arcade validation
const catalog = JSON.parse(await readFile(new URL('../games/catalog.json', import.meta.url), 'utf8'));
const liveCheck = validateArcadeCatalog(catalog);
assert.equal(liveCheck.ok, true, `games/catalog.json failed validation: ${liveCheck.errors.join('; ')}`);

// 2) Verify validator rejects insecure, duplicate, localhost, and incomplete entries
assert.equal(validateArcadeCatalog([]).ok, false);
assert.equal(
  validateArcadeCatalog([{ title: 'Bad', creator: 'dev', description: 'http', url: 'http://example.com' }]).ok,
  false
);
assert.equal(
  validateArcadeCatalog([{ title: 'Local', creator: 'dev', description: 'local', url: 'https://localhost:8080/' }]).ok,
  false
);
assert.equal(
  validateArcadeCatalog([
    { title: 'Dup', creator: 'dev', description: 'a', url: 'https://example.com/a' },
    { title: 'Dup', creator: 'dev', description: 'b', url: 'https://example.com/b' },
  ]).ok,
  false
);

// 3) Verify sdk/bibo.js syntax & Hello AR starter example references sdk/bibo.js
execFileSync(process.execPath, ['--check', new URL('../sdk/bibo.js', import.meta.url).pathname]);
const helloHtml = await readFile(new URL('../examples/hello-ar/index.html', import.meta.url), 'utf8');
assert.ok(helloHtml.includes('../../sdk/bibo.js'), 'examples/hello-ar/index.html should import sdk/bibo.js');
assert.ok(helloHtml.includes('createBiboAR'), 'examples/hello-ar/index.html should call createBiboAR');

console.log(`SDK and Arcade catalog checks passed (${catalog.length} catalog entries verified).`);
