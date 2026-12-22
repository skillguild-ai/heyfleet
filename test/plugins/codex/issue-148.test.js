// Independent tests for issue 148 (Codex plugin):
//   - Point 4: plugins/codex/scripts/gate.js parentExecutable(pid) calls /bin/ps
//     so it still resolves a live process other than process.pid when PATH="".
//   - Point 5: plugins/codex/scripts/run-node.sh disables filename pattern (glob)
//     expansion when splitting PATH (set -f / set +f), skips a directory named
//     `node` ([ -f ] && [ -x ]), and handles empty PATH="" cleanly without error
//     or adding a trailing colon.
//
// Requirement: work/issue-148/issue.md & work/issue-148/interface.md sections 4 & 5.
// Node 26 built-ins only; all scratch files stay under <repo>/.tmp via scratch(t).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch } from '../../core/helpers/procs.js';
import { scriptsDir } from './helpers.js';

const LAUNCHER = path.join(scriptsDir, 'run-node.sh');
const GATE_URL = pathToFileURL(path.join(scriptsDir, 'gate.js')).href;
const REAL_NODE = process.execPath;
const REAL_MAJOR = Number(process.versions.node.split('.')[0]);
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

// Fake `node` executable using only POSIX builtins + absolute REAL_NODE so it
// runs cleanly even when PATH="".
function fakeNode(s, folderRel, version, { mark = null, filename = 'node' } = {}) {
  const dir = path.join(s.dir, folderRel);
  fs.mkdirSync(dir, { recursive: true });
  const runBody = mark === null
    ? `echo "decoy fake node v${version} was executed" >&2\nexit 97`
    : `FAKE_MARK=${mark} exec "${REAL_NODE}" "$@"`;
  const script = `#!/bin/sh
case "$1" in
  -v|--version) echo "v${version}"; exit 0 ;;
esac
${runBody}
`;
  const file = path.join(dir, filename);
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

function echoScript(s) {
  const file = path.join(s.dir, 'scripts-elsewhere', 'echo.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  major: Number(process.versions.node.split('.')[0]),
  mark: process.env.FAKE_MARK ?? null,
  path: process.env.PATH ?? null,
}));
`,
  );
  return file;
}

function hostFallbackHasNode26() {
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
    } catch {
      continue;
    }
    const r = spawnSync(candidate, ['-v'], { encoding: 'utf8', timeout: 5000 });
    const m = /^v(\d+)\./.exec((r.stdout ?? '').trim());
    if (r.status === 0 && m && Number(m[1]) >= 26) return candidate;
  }
  return null;
}

// ============================================================ Point 4: /bin/ps in Codex gate

test('issue-148.4 Codex gate parentExecutable(process.ppid) resolves under empty PATH="" and still returns null for invalid/exited pids', posixOnly, (t) => {
  const s = scratch(t, 'issue148-codex-gate-');
  const probe = path.join(s.dir, 'probe.mjs');
  const exitedPid = spawnSync(REAL_NODE, ['-e', '']).pid;
  assert.ok(Number.isInteger(exitedPid) && exitedPid > 1, 'set-up: captured exited pid');

  fs.writeFileSync(
    probe,
    `import { parentExecutable } from ${JSON.stringify(GATE_URL)};
process.stdout.write(JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  ppidExe: parentExecutable(process.ppid),
  invalidZero: parentExecutable(0),
  invalidNeg: parentExecutable(-1),
  invalidHigh: parentExecutable(999999999),
  exitedExe: parentExecutable(${exitedPid}),
}));
`,
  );

  // Positive contrast: with /bin on PATH, parentExecutable(process.ppid) succeeds.
  const withBin = spawnSync(REAL_NODE, [probe], {
    env: { PATH: '/bin:/usr/bin' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(withBin.error, undefined, withBin.error?.message);
  assert.equal(withBin.status, 0, `with /bin: stderr=${withBin.stderr}`);
  const ref = JSON.parse(withBin.stdout);
  assert.notEqual(ref.ppid, ref.pid, 'set-up: child tests a pid distinct from its own process.pid');
  assert.equal(typeof ref.ppidExe, 'string', `contrast with /bin returned string: ${JSON.stringify(ref)}`);
  assert.ok(ref.ppidExe.length > 0, 'contrast executable path is non-empty');

  // Target behaviour: with completely empty PATH="", parentExecutable(process.ppid) still resolves via /bin/ps.
  const emptyPath = spawnSync(REAL_NODE, [probe], {
    env: { PATH: '' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(emptyPath.error, undefined, emptyPath.error?.message);
  assert.equal(emptyPath.status, 0, `empty PATH: stderr=${emptyPath.stderr}`);
  const got = JSON.parse(emptyPath.stdout);
  assert.notEqual(got.ppid, got.pid, 'tested pid distinct from process.pid');
  assert.equal(typeof got.ppidExe, 'string', `parentExecutable(ppid) under PATH="" returned ${JSON.stringify(got.ppidExe)}`);
  assert.ok(got.ppidExe.length > 0, 'non-empty executable path under PATH=""');
  assert.equal(got.ppidExe, ref.ppidExe, 'matches result obtained with /bin on PATH');
  assert.equal(got.invalidZero, null, 'pid 0 -> null');
  assert.equal(got.invalidNeg, null, 'pid -1 -> null');
  assert.equal(got.invalidHigh, null, 'nonexistent pid -> null');
  assert.equal(got.exitedExe, null, 'exited pid -> null');
});

// ============================================================ Point 5: Codex run-node.sh

test('issue-148.5 Codex run-node.sh does not expand glob patterns (* and ?) in PATH to execute a decoy node', posixOnly, (t) => {
  const s = scratch(t, 'issue148-codex-glob-');
  const home = path.join(s.dir, 'home');
  const cwd = path.join(s.dir, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  // Decoy Node 28 inside a directory matched by `<glob-root>/*` and `<glob-root>/d?c`.
  fakeNode(s, path.join('glob-root', 'dec'), '28.0.0', { mark: null });
  const good = fakeNode(s, 'good-26', '26.2.0', { mark: 'good-after-glob' });
  const script = echoScript(s);

  const globRoot = path.join(s.dir, 'glob-root');
  const pathEnv = `${globRoot}/*:${globRoot}/d?c:${good.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  for (const viaSh of [true, false]) {
    const cmd = viaSh ? '/bin/sh' : LAUNCHER;
    const args = viaSh ? [LAUNCHER, script, 'hello'] : [script, 'hello'];
    const r = spawnSync(cmd, args, {
      cwd,
      env: { HOME: home, PATH: pathEnv },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(r.error, undefined, r.error?.message);
    assert.equal(r.status, 0, `viaSh=${viaSh}: must not run decoy (exit 97); stderr=${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.mark, 'good-after-glob', `viaSh=${viaSh}: fell through glob entries to good Node 26`);
    assert.deepEqual(out.args, ['hello']);
    assert.equal(out.path, pathEnv, `viaSh=${viaSh}: PATH preserved verbatim without trailing colon`);
  }
});

test('issue-148.5 Codex run-node.sh skips a directory named node on PATH cleanly ([ -f ] && [ -x ])', posixOnly, (t) => {
  const s = scratch(t, 'issue148-codex-dirnode-');
  const home = path.join(s.dir, 'home');
  const cwd = path.join(s.dir, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  const dirWithSubdirNode = path.join(s.dir, 'dir-with-node-folder');
  fs.mkdirSync(path.join(dirWithSubdirNode, 'node'), { recursive: true });
  fs.chmodSync(path.join(dirWithSubdirNode, 'node'), 0o755);

  const good = fakeNode(s, 'good-26', '26.3.0', { mark: 'after-dir-node' });
  const script = echoScript(s);
  const pathEnv = `${dirWithSubdirNode}:${good.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const r = spawnSync('/bin/sh', [LAUNCHER, script, 'ok'], {
    cwd,
    env: { HOME: home, PATH: pathEnv },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(r.status, 0, `exit 0; stderr=${r.stderr}`);
  assert.equal(r.stderr, '', `no stderr noise from directory named node; got: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mark, 'after-dir-node');
  assert.deepEqual(out.args, ['ok']);
  assert.equal(out.path, pathEnv, 'PATH unchanged with no trailing colon');
});

test('issue-148.5 Codex run-node.sh handles empty PATH="" cleanly without running cwd ./node or adding a trailing colon', posixOnly, (t) => {
  assert.ok(REAL_MAJOR >= 26, `set-up: Node >= 26 (got ${process.version})`);
  const s = scratch(t, 'issue148-codex-emptypath-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });

  // Place a decoy `./node` in cwd: a broken empty-PATH loop that treats "" or
  // a trailing colon as "." would execute this decoy and exit 97.
  const cwdDecoy = fakeNode(s, 'cwd-with-decoy', '28.0.0', { mark: null });
  const script = echoScript(s);

  const r = spawnSync('/bin/sh', [LAUNCHER, script, 'empty-path'], {
    cwd: cwdDecoy.dir,
    env: { HOME: home, PATH: '' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.error, undefined, r.error?.message);
  assert.notEqual(r.status, 97, `empty PATH must never execute decoy ./node in cwd; stderr=${r.stderr}`);

  const hostFallback = hostFallbackHasNode26();
  if (hostFallback) {
    assert.equal(r.status, 0, `fell through to ${hostFallback} under PATH=""; stderr=${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.path, '', 'PATH stays empty string "" with no trailing colon');
    assert.deepEqual(out.args, ['empty-path']);
    assert.ok(out.major >= 26, `ran Node >= 26 (got ${out.major})`);
  } else {
    assert.equal(r.status, 127, `when no fallback Node 26 exists, exits 127 cleanly; stderr=${r.stderr}`);
  }
});
