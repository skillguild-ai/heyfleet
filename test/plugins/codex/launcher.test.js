// Tests for issue 16.1, the Codex plugin's launcher:
// plugins/codex/scripts/run-node.sh <script> [args...].
// Requirement: work/issue-16-codex/interface.md R7: runs the script with the
//   first Node whose major version is 26 or more, trying every `node` on PATH
//   in PATH order (then Homebrew's, then /usr/local/bin's); passes args,
//   stdin, stdout and the exit code through; works whatever the current
//   folder is. R8: works from an unrelated folder.
// Spec: package.json engines (node >=26); specs/harness-plugins/spec.md "One
//   native plugin per harness" (starts from its own install folder).
//
// Fake `node` programs are shell scripts in a scratch folder, put before the
// real Node on PATH. A fake reports its version for `-v`/`--version`, and
// for any other option (such as -e or -p) runs the real Node with a preload
// that makes process.version and process.versions.node say its version. A
// fake below 26 that is asked to run a script fails loudly (exit 97), so a
// launcher that used it shows. The fallbacks to /opt/homebrew/bin/node and
// /usr/local/bin/node, and "none found", depend on the machine and are not
// tested here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scratch } from '../../core/helpers/procs.js';
import { scriptsDir } from './helpers.js';

const LAUNCHER = path.join(scriptsDir, 'run-node.sh');
const REAL_NODE = process.execPath;
const REAL_MAJOR = Number(process.versions.node.split('.')[0]);

// A folder holding one fake `node` that reports `version` (e.g. '24.3.0').
// mark: when set, the fake runs scripts with the real Node and FAKE_MARK=mark
// in their environment; when null, it refuses to run a script (exit 97).
function fakeNode(s, name, version, { mark = null } = {}) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const preload = path.join(dir, 'pretend.mjs');
  fs.writeFileSync(
    preload,
    `Object.defineProperty(process, 'version', { value: 'v${version}' });\n` +
      `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '${version}' } });\n` +
      `process.env.FAKE_MARK = ${JSON.stringify(mark ?? `${name}-option`)};\n`,
  );
  const runScript = mark === null
    ? 'echo "fake node ' + version + ' was asked to run a script" >&2\nexit 97'
    : `FAKE_MARK=${mark} exec "${REAL_NODE}" "$@"`;
  const script = `#!/bin/sh
case "$1" in
  -v|--version) echo "v${version}"; exit 0 ;;
  -*) exec "${REAL_NODE}" --import "${preload}" "$@" ;;
esac
${runScript}
`;
  const file = path.join(dir, 'node');
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return dir;
}

// A script that reports what it got: args, stdin, Node major, marker, cwd.
function echoScript(s) {
  const file = path.join(s.dir, 'scripts-elsewhere', 'echo.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  input,
  major: Number(process.versions.node.split('.')[0]),
  mark: process.env.FAKE_MARK ?? null,
  cwd: process.cwd(),
}));
process.exitCode = Number(process.env.EXIT_WITH ?? 0);
`,
  );
  return file;
}

function run(s, { pathDirs, args, input = '', exitWith = 0 }) {
  const cwd = path.join(s.dir, 'unrelated-folder');
  fs.mkdirSync(cwd, { recursive: true });
  const result = spawnSync(LAUNCHER, args, {
    cwd,
    env: { PATH: [...pathDirs, '/usr/bin', '/bin'].join(':'), HOME: s.dir, EXIT_WITH: String(exitWith) },
    input,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `spawn: ${result.error?.message}`);
  return { ...result, cwd: fs.realpathSync(cwd) };
}

const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

test('R7 a node 24 first on PATH is skipped; the script runs on the real Node with args, stdin and stdout passed', posixOnly, (t) => {
  assert.ok(REAL_MAJOR >= 26, `set-up: the test runs on Node 26 or later (got ${process.version})`);
  const s = scratch(t, 'issue16-launch-');
  const old = fakeNode(s, 'old-node', '24.3.0');
  const script = echoScript(s);
  const r = run(s, { pathDirs: [old, path.dirname(REAL_NODE)], args: [script, 'a b', '', 'c'], input: 'hello\nworld' });
  assert.equal(r.status, 0, `exit 0; stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.args, ['a b', '', 'c'], 'args as given, spaces and empty ones kept');
  assert.equal(out.input, 'hello\nworld', 'stdin passed through');
  assert.equal(out.major, REAL_MAJOR, 'the real Node ran it');
  assert.equal(out.mark, null, 'not the fake');
  assert.equal(fs.realpathSync(out.cwd), r.cwd, 'the current folder is kept');
});

test('R7 the exit code of the script passes through', posixOnly, (t) => {
  const s = scratch(t, 'issue16-launch-');
  const old = fakeNode(s, 'old-node', '24.3.0');
  const script = echoScript(s);
  for (const code of [0, 3, 42]) {
    const r = run(s, { pathDirs: [old, path.dirname(REAL_NODE)], args: [script], exitWith: code });
    assert.equal(r.status, code, `exit ${code}; stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).major, REAL_MAJOR);
  }
});

test('R7 PATH order: a node 25 is skipped, and the first node of 26 or more is used, not a later one', posixOnly, (t) => {
  const s = scratch(t, 'issue16-launch-');
  const v25 = fakeNode(s, 'node-25', '25.9.9');
  const first = fakeNode(s, 'node-26-first', '26.0.0', { mark: 'first' });
  const second = fakeNode(s, 'node-27-second', '27.1.0', { mark: 'second' });
  const script = echoScript(s);
  const r = run(s, { pathDirs: [v25, first, second, path.dirname(REAL_NODE)], args: [script, 'x'] });
  assert.equal(r.status, 0, `exit 0; stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mark, 'first');
  assert.deepEqual(out.args, ['x']);

  // The contrast: with the 26 fake taken away, the next one on PATH runs it.
  const r2 = run(s, { pathDirs: [v25, second, path.dirname(REAL_NODE)], args: [script] });
  assert.equal(r2.status, 0, `exit 0; stderr: ${r2.stderr}`);
  assert.equal(JSON.parse(r2.stdout).mark, 'second');
});

test('R7/R8 a script given by a path relative to the current folder runs from that folder', posixOnly, (t) => {
  const s = scratch(t, 'issue16-launch-');
  const script = echoScript(s);
  const cwd = path.dirname(script);
  const r = spawnSync(LAUNCHER, ['./echo.mjs', 'y'], {
    cwd,
    env: { PATH: `${path.dirname(REAL_NODE)}:/usr/bin:/bin`, HOME: s.dir },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, `exit 0; stderr: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout).args, ['y']);
});
