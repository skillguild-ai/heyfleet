// The files that the npm package would hold. Not a test file (no .test.js suffix).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratch } from './procs.js';

// Their paths from the root of the repository, as npm pack lists them. Nothing is written or sent.
export function packedFiles(t) {
  const { dir } = scratch(t, 'npm-pack-');
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
  // Under npm test, npm says where it is; else it is on PATH (a .cmd file on Windows, which needs a shell).
  const cli = process.env.npm_execpath;
  const [command, first] = /npm-cli\.js$/.test(cli ?? '') ? [process.execPath, [cli]] : ['npm', []];
  const res = spawnSync(command, [...first, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    timeout: 60000,
    shell: command === 'npm' && process.platform === 'win32',
    env: { ...process.env, npm_config_cache: dir, npm_config_update_notifier: 'false' },
  });
  assert.equal(res.status, 0, `npm pack: ${res.error ?? res.stderr}`);
  const out = JSON.parse(res.stdout);
  const [pack] = Object.values(out); // a list, or an object by package name in newer versions of npm
  return pack.files.map((f) => f.path);
}
