import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import packageJson from '../package.json' with {type: 'json'};

const wordmark = String.raw` _____      _      _  __  _   _   _____    ___
|_   _|    / \    | |/ / | | | | |_   _|  / _ \
  | |     / _ \   | ' /  | | | |   | |   | | | |
  | |    / ___ \  | . \  | |_| |   | |   | |_| |
  |_|   /_/   \_\ |_|\_\  \___/    |_|    \___/`;

test('the development command prints only the Takuto wordmark and version footer', () => {
  const {error, status, stderr, stdout} = spawnSync('npm --silent run dev', {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    shell: true,
    timeout: 15_000,
  });

  assert.ifError(error);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, `${wordmark}\n\ntakuto ${packageJson.version}\n`);
});
