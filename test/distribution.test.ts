import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import packageJson from '../package.json' with {type: 'json'};
import {clientFetch, volume} from './reference-process.js';

test('serve accepts an authenticated run through the public API', {timeout: 15_000}, async t => {
  const fixture = await volume(t);
  const {api} = await fixture.start(false, 'serve');
  const response = await clientFetch(`${api}/runs`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'Idempotency-Key': 'installed-cli'},
    body: JSON.stringify({task: 'distribution smoke test'}),
  });

  assert.equal(response.status, 201);
  await response.text();
});

test('the npm tarball contains the executable, MIT license, and self-hosting guide', () => {
  const {error, status, stderr, stdout} = spawnSync('npm pack --dry-run --json --offline', {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    shell: true,
    timeout: 60_000,
  });
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  const [archive] = JSON.parse(stdout) as {version: string; files: {path: string}[]}[];
  assert.ok(archive);
  assert.ok('license' in packageJson, 'package.json must declare the license');
  assert.equal(packageJson.license, 'MIT');
  assert.equal(archive.version, packageJson.version);
  assert.equal(packageJson.engines.node, '^22.13.0 || >=24.0.0');
  const paths = new Set(archive.files.map(file => file.path));
  for (const path of ['dist/cli.js', 'dist/reference-server.js', 'LICENSE', 'docs/self-hosting.md', 'docs/openapi-v1.yaml', 'docs/openapi-openai-compat.yaml', 'docs/decisions/0002-openai-compatible-surface.md']) {
    assert.ok(paths.has(path), `${path} must be shipped`);
  }
  assert.ok([...paths].every(path => ['LICENSE', 'README.md', 'package.json'].includes(path) || /^(dist|docs)\//.test(path)));
});

test('Takuto declares no install hooks', () => {
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']) {
    assert.ok(!Object.hasOwn(packageJson.scripts, hook), `${hook} would run during installation`);
  }
});
